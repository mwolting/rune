//! CPU-first rendering for the worker's two transferred canvases.

use std::{cell::Cell, rc::Rc, sync::Arc};

use wasm_bindgen::{JsCast, prelude::*};
use web_sys::{ImageData, OffscreenCanvas, OffscreenCanvasRenderingContext2d};

use super::super::{
    app::{CompositorFrame, WebApp},
    draw, gpu, health, web_math,
};
use crate::{
    frame::{compositor::CpuCompositorArgs, host_step},
    render::{
        Gpu, Renderer as GpuRenderer,
        cpu_boot::{self, CpuPainter, NeedsGpu, Painted, Scene, Target},
    },
    time::{Instant, now},
};

#[wasm_bindgen(module = "/src/platform/web/cpu_canvas.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = putRgbaStrip)]
    fn put_rgba_strip(
        ctx: &OffscreenCanvasRenderingContext2d,
        image: &ImageData,
        rgba_bytes: &[u8],
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) -> Result<bool, JsValue>;
}

pub(super) struct Renderer {
    cpu: Result<CpuSurface, &'static str>,
    gpu: GpuState,
    last_draw: Option<Instant>,
}

type InitResult = Result<Box<GpuSurface>, String>;

enum GpuState {
    Start(OffscreenCanvas),
    Initializing(Rc<Cell<Option<InitResult>>>),
    Ready(Box<GpuSurface>),
    CpuOnly,
}

impl Renderer {
    pub(super) fn new(cpu: OffscreenCanvas, gpu: OffscreenCanvas, cpu_only: bool) -> Self {
        Self {
            cpu: CpuSurface::new(cpu),
            gpu: if cpu_only {
                GpuState::CpuOnly
            } else {
                GpuState::Start(gpu)
            },
            last_draw: None,
        }
    }

    /// Returns the canvas that received a visible frame (`true` for GPU), if any.
    pub(super) fn draw(
        &mut self,
        app: &mut dyn WebApp,
        width: u32,
        height: u32,
        scale: f32,
    ) -> Result<Option<bool>, String> {
        if width == 0 || height == 0 {
            return Ok(None);
        }
        let at = now();
        let dt = self.last_draw.replace(at).map_or(0.0, |previous| {
            at.saturating_duration_since(previous)
                .as_secs_f64()
                .min(crate::frame::clock::MAX_GAP)
        });
        let size = (width, height);

        if let GpuState::Start(canvas) = &self.gpu {
            let rt = app.rt();
            self.gpu = init_gpu(
                canvas.clone(),
                size,
                rt.srgb_blend(),
                rt.transparent,
                app.compositor_features(),
            );
        }
        if let GpuState::Initializing(pending) = &self.gpu
            && let Some(result) = pending.take()
        {
            self.gpu = match result {
                Ok(side) => {
                    let rt = app.rt_mut();
                    rt.invalidate_text_atlas();
                    rt.images.invalidate();
                    GpuState::Ready(side)
                }
                Err(error) => {
                    warn_gpu(&error);
                    GpuState::CpuOnly
                }
            };
        }
        if let GpuState::Ready(side) = &mut self.gpu {
            match side.draw(app, size, dt) {
                Ok(GpuDraw::Presented) => {
                    if let Ok(cpu) = &mut self.cpu {
                        cpu.backing = None;
                    }
                    return Ok(Some(true));
                }
                Ok(GpuDraw::PaintCpu) => {}
                Ok(GpuDraw::Rebuild) => return Ok(None),
                Err(error) => {
                    warn_gpu(&error);
                    let rt = app.rt_mut();
                    rt.set_outline_gliding(false);
                    draw::sync_rt_cpu(rt, Some(crate::RenderTier::SoftwareCpu));
                    cpu_boot::attach_text(&mut rt.text.atlas);
                    rt.invalidate_text_atlas();
                    rt.images.invalidate();
                    rt.invalidate();
                    app.release_compositor_gpu();
                    self.gpu = GpuState::CpuOnly;
                    super::wake();
                    return Ok(None);
                }
            }
        }

        let cpu_only = matches!(self.gpu, GpuState::CpuOnly);
        if cpu_only {
            app.rt_mut()
                .set_render_tier(Some(crate::RenderTier::SoftwareCpu));
        }
        let drawn = self
            .cpu
            .as_mut()
            .map_err(|error| (*error).to_owned())
            .and_then(|cpu| cpu.draw(app, size, scale, dt));
        match drawn {
            Ok(true) => Ok(Some(false)),
            Ok(false) => Ok(None),
            Err(error) if cpu_only => Err(error),
            Err(_) => Ok(None),
        }
    }
}

struct CpuSurface {
    canvas: OffscreenCanvas,
    ctx: OffscreenCanvasRenderingContext2d,
    backing: Option<CpuBacking>,
}

struct CpuBacking {
    size: (u32, u32),
    painter: CpuPainter,
    pixels: Vec<u8>,
    strip: ImageData,
    rgba: Vec<u8>,
}

impl CpuSurface {
    fn new(canvas: OffscreenCanvas) -> Result<Self, &'static str> {
        let ctx = canvas
            .get_context("2d")
            .map_err(|_| "worker CPU canvas could not open a 2D context")?
            .ok_or("worker CPU canvas has no 2D context")?
            .dyn_into()
            .map_err(|_| "worker CPU canvas returned an invalid 2D context")?;
        Ok(Self {
            canvas,
            ctx,
            backing: None,
        })
    }

    fn draw(
        &mut self,
        app: &mut dyn WebApp,
        (w, h): (u32, u32),
        scale: f32,
        dt: f64,
    ) -> Result<bool, String> {
        use web_math::cpu_canvas::{
            cpu_strip_height, dirty_rect_strip_slices, swizzle_bgra_strip_to_rgba,
        };

        if self
            .backing
            .as_ref()
            .is_none_or(|backing| backing.size != (w, h))
        {
            let len = (w as usize)
                .checked_mul(h as usize)
                .and_then(|pixels| pixels.checked_mul(4))
                .ok_or("worker CPU canvas dimensions overflow")?;
            let strip = ImageData::new_with_sw(w, cpu_strip_height(w, h, true))
                .map_err(|error| format!("worker CPU canvas ImageData allocation: {error:?}"))?;
            self.backing = None;
            let mut pixels = Vec::new();
            pixels
                .try_reserve_exact(len)
                .map_err(|error| format!("worker CPU canvas allocation: {error}"))?;
            pixels.resize(len, 0);
            self.backing = Some(CpuBacking {
                size: (w, h),
                painter: CpuPainter::new(1),
                pixels,
                strip,
                rgba: Vec::new(),
            });
        }
        let backing = self.backing.as_mut().expect("CPU backing initialized");
        let painted = backing
            .paint(app, dt)
            .map_err(|reason| format!("worker CPU canvas could not paint ({})", reason.name()))?;
        let resized = self.canvas.width() != w || self.canvas.height() != h;
        if self.canvas.width() != w {
            self.canvas.set_width(w);
        }
        if self.canvas.height() != h {
            self.canvas.set_height(h);
        }
        // Canvas2D didn't move the previous pixels when the painter used its scroll fast path.
        let full = [[0, 0, w, h]];
        let rects = if resized || painted.scrolled.is_some() {
            &full[..]
        } else {
            &painted.rects
        };
        let transparent = app.rt().transparent;
        for &rect in rects {
            for upload in dirty_rect_strip_slices(w, h, rect, backing.strip.height()) {
                let Some(len) = swizzle_bgra_strip_to_rgba(
                    &backing.pixels[upload.byte_start..upload.byte_end],
                    w,
                    upload.x0,
                    upload.rw,
                    upload.rh,
                    transparent,
                    &mut backing.rgba,
                ) else {
                    backing.painter.forget();
                    return Err("worker CPU canvas could not convert pixels".into());
                };
                if !matches!(
                    put_rgba_strip(
                        &self.ctx,
                        &backing.strip,
                        &backing.rgba[..len],
                        upload.x0,
                        upload.y0,
                        upload.rw,
                        upload.rh
                    ),
                    Ok(true)
                ) {
                    backing.painter.forget();
                    return Err("worker CPU canvas could not upload pixels".into());
                }
            }
        }
        let rt = app.rt_mut();
        backing
            .painter
            .sync_resident_caches(&mut rt.text.atlas.resident_caches);
        rt.record_presented_damage_u32_at_scale(rects, scale);
        Ok(!rects.is_empty())
    }
}

impl CpuBacking {
    fn paint(&mut self, app: &mut dyn WebApp, dt: f64) -> Result<Painted, NeedsGpu> {
        use web_math::cpu_canvas::{WebCpuNeedsGpuAction, classify_cpu_needs_gpu};

        let (w, h) = self.size;
        self.painter.fill_masks(&mut app.rt_mut().text.atlas);
        let mut paint = |degraded| {
            if app.has_compositor() && app.compositor_supports_cpu() {
                let outcome = app.render_cpu_compositor(CpuCompositorArgs {
                    painter: &mut self.painter,
                    pixels: &mut self.pixels,
                    size: self.size,
                    stride: w as usize * 4,
                    lcd: !app.rt().transparent && app.rt().text.atlas.lcd,
                    degraded,
                    dt,
                    update_ms: 0.0,
                });
                if outcome.animating {
                    super::wake();
                }
                return outcome.painted;
            }
            let rt = app.rt();
            let mut scene = Scene::new(
                &rt.instances,
                &rt.text.atlas,
                &rt.images,
                self.size,
                rt.clear_color_for([w as f32, h as f32]),
            )
            .srgb_blend(rt.srgb_blend())
            .fade_stops(rt.fade_stops())
            .backdrop_filters(rt.backdrop_filters())
            .effect_backdrops(rt.effect_backdrops())
            .native_surfaces(!rt.surfaces.is_empty())
            .compositor(app.has_compositor())
            .font_smoothing(rt.font_smoothing())
            .degraded(degraded);
            if rt.transparent {
                scene = scene.lcd(false);
            }
            self.painter
                .paint(&scene, &mut Target::new(&mut self.pixels, w, h))
        };
        match paint(false) {
            Err(why)
                if matches!(
                    classify_cpu_needs_gpu(why),
                    WebCpuNeedsGpuAction::PaintDegraded(_)
                ) =>
            {
                paint(true)
            }
            result => result,
        }
    }
}

struct GpuSurface {
    renderer: GpuRenderer,
    surface: rune_gpu::Surface<'static>,
    gpu: Gpu,
    config: rune_gpu::SurfaceConfiguration,
    max_dim: u32,
    handover: Handover,
    _watch: health::GpuWatch,
}

enum Handover {
    FirstFrame,
    Checking(Rc<Cell<FrameCheck>>),
    Active,
}

enum FrameCheck {
    Pending,
    Passed,
    Failed(String),
}

enum GpuDraw {
    PaintCpu,
    Rebuild,
    Presented,
}

impl GpuSurface {
    fn draw(&mut self, app: &mut dyn WebApp, size: (u32, u32), dt: f64) -> Result<GpuDraw, String> {
        if self.gpu.is_lost() {
            return Err("WebGPU device lost".into());
        }
        if let Some(error) = self.renderer.poll_uber_check() {
            return Err(error);
        }
        self.renderer.poll_breaker_checks(&self.gpu.device);
        if matches!(self.handover, Handover::FirstFrame) && self.renderer.checking_gpu() {
            return Ok(GpuDraw::PaintCpu);
        }
        if let Handover::Checking(check) = &self.handover {
            match check.replace(FrameCheck::Pending) {
                FrameCheck::Pending => return Ok(GpuDraw::PaintCpu),
                FrameCheck::Passed => {
                    self.handover = Handover::Active;
                    self.renderer.set_retain_cpu_for_handover(false);
                    let rt = app.rt_mut();
                    self.renderer.attach_text(&mut rt.text.atlas);
                    rt.set_outline_gliding(self.gpu.outline_gliding());
                    draw::sync_rt_gpu(rt, Some(Arc::new(self.gpu.adapter.get_info())));
                    rt.invalidate();
                    super::wake();
                    // The worker host steps the invalidated scene before showing the GPU canvas.
                    return Ok(GpuDraw::Rebuild);
                }
                FrameCheck::Failed(error) => return Err(error),
            }
        }
        if size.0 > self.max_dim || size.1 > self.max_dim {
            return Err(format!(
                "WebGPU canvas size exceeds the device limit of {}",
                self.max_dim
            ));
        }
        if matches!(self.handover, Handover::Active) {
            self.submit(app, size, dt)?;
            app.rt_mut()
                .record_gpu_present_damage(None, Some("worker whole frame"));
            return Ok(GpuDraw::Presented);
        }

        let scopes =
            health::push_owned_scopes(&self.gpu.device).ok_or("WebGPU error scopes unavailable")?;
        let submitted = self.submit(app, size, dt);
        let check = Rc::new(Cell::new(FrameCheck::Pending));
        let pending = Rc::downgrade(&check);
        let queue = self.gpu.queue.clone();
        scopes.pop(move |error| {
            let Some(check) = pending.upgrade() else {
                return;
            };
            if let Some(error) = error {
                check.set(FrameCheck::Failed(error));
                super::wake();
                return;
            }
            queue.on_submitted_work_done(move || {
                if let Some(check) = pending.upgrade() {
                    check.set(FrameCheck::Passed);
                    super::wake();
                }
            });
        });
        submitted?;
        self.handover = Handover::Checking(check);
        Ok(GpuDraw::PaintCpu)
    }

    fn submit(&mut self, app: &mut dyn WebApp, size: (u32, u32), dt: f64) -> Result<(), String> {
        if matches!(self.handover, Handover::FirstFrame)
            || (self.config.width, self.config.height) != size
        {
            (self.config.width, self.config.height) = size;
            self.surface.configure(&self.gpu.device, &self.config);
            if let Some(error) = self.surface.take_configure_error() {
                return Err(error);
            }
        }
        use rune_gpu::CurrentSurfaceTexture;
        let frame = match self.surface.get_current_texture() {
            CurrentSurfaceTexture::Success(frame) | CurrentSurfaceTexture::Suboptimal(frame) => {
                frame
            }
            status => return Err(format!("WebGPU canvas acquisition failed ({status:?})")),
        };
        let target = frame.texture.create_view(&rune_gpu::TextureViewDescriptor {
            format: (self.renderer.format() != self.config.format)
                .then_some(self.renderer.format()),
            ..Default::default()
        });
        let (device, queue) = (&self.gpu.device, &self.gpu.queue);
        let renderer = &mut self.renderer;
        let rt = app.rt_mut();
        renderer.upload_images(device, queue, &mut rt.images);
        #[cfg(feature = "native-surface")]
        crate::render::runtime_hooks::prepare_gpu_surfaces(renderer, device, queue, rt, size);
        renderer.set_frame_wake(rt.live_wake());
        host_step::watch_element_shaders(renderer, &self.gpu, rt);
        host_step::sync_effect_slices(renderer, rt);
        let mut encoder = renderer
            .core
            .create_command_encoder(device, &Default::default());
        if app.has_compositor() {
            let format = renderer.format();
            if app.render_compositor(CompositorFrame {
                device,
                queue,
                encoder: &mut encoder,
                target: &target,
                format,
                size,
                dt,
                update_ms: 0.0,
                ui: renderer,
            }) {
                super::wake();
            }
        } else {
            let rt = app.rt_mut();
            let clear = rt.clear_color_for([size.0 as f32, size.1 as f32]);
            host_step::draw_ui(renderer, &self.gpu, &mut encoder, &target, rt, size, clear);
        }
        if self.gpu.is_lost() {
            return Err("WebGPU device lost while encoding".into());
        }
        renderer.core.submit_tracked(queue, encoder);
        queue.present(frame);
        Ok(())
    }
}

impl Drop for GpuSurface {
    fn drop(&mut self) {
        self.surface.unconfigure();
    }
}

fn init_gpu(
    canvas: OffscreenCanvas,
    size: (u32, u32),
    srgb_blend: bool,
    transparent: bool,
    features: rune_gpu::Features,
) -> GpuState {
    let pending = Rc::new(Cell::new(None));
    let answer = Rc::downgrade(&pending);
    rune_core::web_promise::spawn_local(async move {
        let result = make_gpu(canvas, size, srgb_blend, transparent, features).await;
        if let Some(answer) = answer.upgrade() {
            answer.set(Some(result));
            super::wake();
        }
    });
    GpuState::Initializing(pending)
}

async fn make_gpu(
    canvas: OffscreenCanvas,
    size: (u32, u32),
    srgb_blend: bool,
    transparent: bool,
    features: rune_gpu::Features,
) -> InitResult {
    health::ensure_web_host_services();
    let mut desc = rune_gpu::InstanceDescriptor::new_without_display_handle();
    desc.backends = rune_gpu::Backends::BROWSER_WEBGPU;
    let instance = rune_gpu::Instance::new(desc);
    let adapter = instance
        .request_adapter(&web_math::adapter_options(None))
        .await
        .map_err(|e| e.to_string())?;
    let (required_features, experimental_features) = crate::gpu::experimental::resolve(
        adapter.features(),
        features
            | rune_gpu::Features::TEXTURE_COMPRESSION_BC
            | rune_gpu::Features::TEXTURE_COMPRESSION_ASTC,
    );
    let (device, queue) = adapter
        .request_device(&rune_gpu::DeviceDescriptor {
            label: Some("rune worker"),
            required_features,
            experimental_features,
            required_limits: Gpu::webgpu_required_limits_for(&adapter.limits(), required_features),
            memory_hints: Default::default(),
            trace: Default::default(),
        })
        .await
        .map_err(|e| format!("WebGPU device: {e}"))?;
    let max_dim = device.limits().max_texture_dimension_2d;
    let surface = instance
        .create_surface(rune_gpu::SurfaceTarget::OffscreenCanvas(canvas))
        .map_err(|e| e.to_string())?;
    let gpu = Gpu::from_device(instance, adapter, device, queue);
    let (mut config, format, _) = gpu::canvas_config(&gpu, &surface, size, srgb_blend, transparent)
        .ok_or("WebGPU canvas has no supported configuration")?;
    // The worker encodes whole frames directly into the canvas view.
    config.usage = rune_gpu::TextureUsages::RENDER_ATTACHMENT;
    let (restore, watch) = health::watch(
        &gpu.device,
        gpu.lost_flag(),
        gpu.error_gen_flag(),
        true,
        |_, _| super::wake(),
    );
    gpu.set_web_restore(restore);
    let mut renderer = GpuRenderer::try_new(&gpu.device, format)?;
    renderer.attach_gpu(&gpu);
    renderer.set_srgb_blend(!format.is_srgb());
    renderer.set_retain_cpu_for_handover(true);
    renderer.set_uber_check_wake(Arc::new(super::wake));
    Ok(Box::new(GpuSurface {
        renderer,
        surface,
        gpu,
        config,
        max_dim,
        handover: Handover::FirstFrame,
        _watch: watch,
    }))
}

fn warn_gpu(error: &str) {
    web_sys::console::warn_1(&format!("rune: worker canvas draws on the CPU ({error})").into());
}
