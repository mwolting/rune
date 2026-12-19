//! CPU scene and compositor painting shared by the DOM canvas and the worker.

use super::super::{
    app::WebApp,
    web_math::cpu_canvas::{NeedsGpuLogMask, WebCpuNeedsGpuAction, classify_cpu_needs_gpu},
};
use crate::{
    frame::compositor::CpuCompositorArgs,
    render::cpu_boot::{CpuPainter, NeedsGpu, Painted, Scene, Target},
    runtime::{RuntimeCore, ScaledPaint},
};

pub(in super::super) struct CpuPaintTarget<'a> {
    pub painter: &'a mut CpuPainter,
    pub pixels: &'a mut [u8],
    pub size: (u32, u32),
    pub transparent: bool,
}

impl CpuPaintTarget<'_> {
    pub(in super::super) fn paint_compositor(
        &mut self,
        app: &mut dyn WebApp,
        dt: f64,
        update_ms: f64,
        mut diagnostics: Option<&mut NeedsGpuLogMask>,
        wake: Option<fn()>,
    ) -> Result<(Painted, bool, bool), NeedsGpu> {
        let lcd = !self.transparent && app.rt().text.atlas.lcd;
        let mut paint = |app: &mut dyn WebApp, degraded| {
            let outcome = app.render_cpu_compositor(CpuCompositorArgs {
                painter: self.painter,
                pixels: self.pixels,
                size: self.size,
                stride: self.size.0 as usize * 4,
                lcd,
                degraded,
                dt,
                update_ms,
            });
            if outcome.animating
                && let Some(wake) = wake
            {
                wake();
            }
            outcome
                .painted
                .map(|painted| (painted, degraded, outcome.animating))
        };
        let result = match paint(app, false) {
            Err(reason)
                if matches!(
                    classify_cpu_needs_gpu(reason),
                    WebCpuNeedsGpuAction::PaintDegraded(_)
                ) =>
            {
                if diagnostics
                    .as_mut()
                    .is_some_and(|logged| logged.note(reason))
                {
                    warn_degraded(reason, None);
                }
                let result = paint(app, true);
                if result.is_ok() && diagnostics.is_some() {
                    crate::marks::mark("cpu_first.degraded_paint");
                }
                result
            }
            result => result,
        };
        if let (Err(reason), Some(logged)) = (&result, diagnostics) {
            report_blocked(app.rt(), logged, *reason, None);
        }
        result
    }

    pub(in super::super) fn paint_scene(
        &mut self,
        rt: &RuntimeCore,
        has_compositor: bool,
        scaled: Option<&ScaledPaint>,
        native_size: (u32, u32),
        mut diagnostics: Option<&mut NeedsGpuLogMask>,
    ) -> Result<(Painted, bool, bool), NeedsGpu> {
        let (w, h) = self.size;
        let transparent = self.transparent;
        let scene = build_scene(
            rt,
            self.size,
            rt.clear_color_for([w as f32, h as f32]),
            has_compositor,
            scaled,
            transparent,
        );
        let mut target = Target::new(self.pixels, w, h);
        let reason = match self.painter.paint(&scene, &mut target) {
            Ok(painted) => return Ok((painted, false, false)),
            Err(reason) => reason,
        };
        // A scaled paint can change the instance indices. Attribute failures using the
        // native scene, whose indices match the runtime's element labels.
        let cause = |scene: &Scene<'_>, degraded: bool| {
            let find = |scene: &Scene<'_>| {
                if degraded {
                    scene.blocking_needs_gpu_cause()
                } else {
                    scene.needs_gpu_cause()
                }
                .and_then(|(_, idx)| idx)
            };
            if scaled.is_some() {
                let size = (native_size.0.max(1), native_size.1.max(1));
                let mut native = build_scene(
                    rt,
                    size,
                    rt.clear_color(),
                    has_compositor,
                    None,
                    transparent,
                );
                if degraded {
                    native = native.degraded(true);
                }
                find(&native)
            } else {
                find(scene)
            }
        };
        let (reason, scene, degraded) = match classify_cpu_needs_gpu(reason) {
            WebCpuNeedsGpuAction::PaintDegraded(why) => {
                if diagnostics.as_mut().is_some_and(|logged| logged.note(why)) {
                    let element = rt.needs_gpu_element_label(why, cause(&scene, false));
                    warn_degraded(why, element.as_deref());
                }
                let scene = scene.degraded(true);
                match self.painter.paint(&scene, &mut target) {
                    Ok(painted) => {
                        if diagnostics.is_some() {
                            crate::marks::mark("cpu_first.degraded_paint");
                        }
                        return Ok((painted, true, false));
                    }
                    Err(reason) => (reason, scene, true),
                }
            }
            WebCpuNeedsGpuAction::HoldPreviousFrame(why) => (why, scene, false),
        };
        if let Some(logged) = diagnostics {
            let element = rt.needs_gpu_element_label(reason, cause(&scene, degraded));
            report_blocked(rt, logged, reason, element.as_deref());
        }
        Err(reason)
    }
}

fn build_scene<'a>(
    rt: &'a RuntimeCore,
    size: (u32, u32),
    clear: [f32; 4],
    has_compositor: bool,
    scaled: Option<&'a ScaledPaint>,
    transparent: bool,
) -> Scene<'a> {
    let (instances, backdrop_filters, effect_backdrops, fade_stops, srgb_blend, grayscale) =
        match scaled {
            Some(s) => (
                s.instances.as_slice(),
                s.backdrop_filters.as_slice(),
                s.effect_backdrops.as_slice(),
                s.fade_stops,
                s.srgb_blend,
                s.grayscale_text,
            ),
            None => (
                rt.instances.as_slice(),
                rt.backdrop_filters(),
                rt.effect_backdrops(),
                rt.fade_stops(),
                rt.srgb_blend(),
                false,
            ),
        };
    let mut scene = Scene::new(instances, &rt.text.atlas, &rt.images, size, clear)
        .srgb_blend(srgb_blend)
        .fade_stops(fade_stops)
        .backdrop_filters(backdrop_filters)
        .effect_backdrops(effect_backdrops)
        .native_surfaces(!rt.surfaces.is_empty())
        .compositor(has_compositor)
        .font_smoothing(rt.font_smoothing());
    if transparent || grayscale {
        scene = scene.lcd(false);
    }
    scene
}

fn reason_detail(reason: NeedsGpu, element: Option<&str>) -> String {
    match element {
        Some(path) => format!("{}, element {path:?}", reason.name()),
        None => reason.name().to_owned(),
    }
}

#[cold]
#[inline(never)]
fn warn_degraded(reason: NeedsGpu, element: Option<&str>) {
    let detail = reason_detail(reason, element);
    web_sys::console::warn_1(
        &format!("rune: web CPU canvas degraded GPU-only feature ({detail}) so frames stay live until GPU hand-over").into(),
    );
}

#[cold]
#[inline(never)]
fn report_blocked(
    rt: &RuntimeCore,
    logged: &mut NeedsGpuLogMask,
    reason: NeedsGpu,
    element: Option<&str>,
) {
    if logged.note(reason) {
        let detail = reason_detail(reason, element);
        let msg = format!("web CPU canvas cannot paint ({detail}); holding previous frame for GPU");
        web_sys::console::warn_1(&format!("rune: {msg}").into());
        rune_core::diagnostic::emit(
            rune_core::diagnostic::DiagnosticSubsystem::Surface,
            rune_core::diagnostic::DiagnosticSeverity::Error,
            rune_core::diagnostic::DiagnosticCode::SurfaceUnavailable,
            rt.window_key(),
            &msg,
        );
    }
    crate::window::cpu_first::record_needs_gpu_marks(reason, element);
}
