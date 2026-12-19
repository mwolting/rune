//! Single-canvas application shell for a dedicated worker. No document window or event loop.
use super::{
    app::{PendingApp, WebApp, WebAppExt as _},
    frame::common,
    full_faces, page_fonts, platform,
};
use crate::{
    Env,
    frame::{
        clock::FrameClock,
        host_step::{self, Acquire, FrameHost, Gate, RenderPrep, StepInfo},
    },
    runtime::RuntimeCore,
    time::Instant,
};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{Arc, atomic::Ordering},
};
use wasm_bindgen::prelude::*;

mod input;
mod render;

#[wasm_bindgen(module = "/src/platform/web/worker/scheduler.js")]
extern "C" {
    pub(super) fn active() -> bool;
    fn host() -> JsValue;
    fn send(kind: &str, value: JsValue);
    fn wake();
    #[wasm_bindgen(js_name = sleepUntil)]
    fn sleep_until(ms: f64);
}

fn get(obj: &JsValue, key: &str) -> JsValue {
    js_sys::Reflect::get(obj, &key.into()).unwrap_or_default()
}

struct Viewport {
    width: u32,
    height: u32,
    scale: f32,
}

impl Viewport {
    fn read(value: &JsValue) -> Self {
        let dim = |key| {
            (get(value, key).as_f64().unwrap_or(1.) as u32).clamp(1, super::frame::CPU_MAX_DIM)
        };
        Self {
            width: dim("width"),
            height: dim("height"),
            scale: get(value, "scale").as_f64().unwrap_or(1.).clamp(0.1, 16.) as f32,
        }
    }
    fn logical(&self) -> (f32, f32) {
        (
            self.width as f32 / self.scale,
            self.height as f32 / self.scale,
        )
    }
}

pub(super) fn start(pending: PendingApp) -> Result<(), String> {
    if pending.document
        || !pending.initial_windows.is_empty()
        || !pending.initial_in_canvas.is_empty()
        || !pending.initial_overlays.is_empty()
    {
        return Err("Rune worker requires a single application canvas".into());
    }
    super::segmenter::install();
    let fonts = pending
        .font_urls
        .iter()
        .map(|url| (url.clone(), platform::fetch_bytes(url)))
        .collect::<Vec<_>>();
    rune_core::web_promise::spawn_local(async move {
        let fonts = if fonts.is_empty() {
            Vec::new()
        } else {
            let Some(fonts) = page_fonts::load_eager_fonts(
                fonts,
                false,
                page_fonts::begin_eager_batch(),
                &pending.shared.quitting,
                Some(&pending.window_key),
            )
            .await
            else {
                return;
            };
            fonts
        };
        if let Err(e) = install(pending, fonts) {
            send("error", format!("Rune worker setup failed: {e:?}").into());
        }
    });
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Surface {
    Cpu,
    Gpu,
}

struct Session {
    app: Box<dyn WebApp>,
    shared: Arc<crate::app::SharedCore>,
    clock: FrameClock,
    viewport: Viewport,
    renderer: render::Renderer,
    input: input::Input,
    surface: Option<Surface>,
    key: String,
    ready: Option<crate::app::OnWindow>,
    late_fonts: Vec<String>,
}

fn install(mut pending: PendingApp, fonts: Vec<Vec<u8>>) -> Result<(), JsValue> {
    let host = host();
    let viewport = Viewport::read(&host);
    let cpu = get(&host, "cpu").dyn_into()?;
    let gpu = get(&host, "gpu").dyn_into()?;
    let shared = pending.shared.clone();
    let waker: crate::Waker = Arc::new(wake);
    shared.connect(waker.clone());
    let key = pending.window_key.clone();
    let ready = pending.on_ready.take();
    let late_fonts = std::mem::take(&mut pending.late_font_urls);
    full_faces::install_on_demand(
        std::mem::take(&mut pending.on_demand_fonts),
        false,
        Some(key.clone()),
        wake,
    );
    let cpu_only = pending
        .cpu_first
        .resolve(super::cpu_first_asked().as_deref())
        == crate::CpuFirst::Only;
    let env = Env::new(get(&host, "dark").is_truthy(), viewport.scale);
    let mut app = pending
        .start(fonts, viewport.logical(), env, waker.clone(), waker)
        .app;
    let now = Instant::now();
    let rt = app.rt_mut();
    super::input::configure_runtime_defaults(rt, now);
    crate::render::cpu_boot::attach_text(&mut rt.text.atlas);
    super::draw::sync_rt_cpu(rt, None);
    super::input::configure_input_policies(rt);
    shared.set_visible(get(&host, "visible").is_truthy());
    app.set_window_focus(get(&host, "focused").is_truthy());
    let session = Rc::new(RefCell::new(Session {
        app,
        shared,
        clock: FrameClock::new(now),
        viewport,
        renderer: render::Renderer::new(cpu, gpu, cpu_only),
        input: input::Input::default(),
        surface: None,
        key,
        ready,
        late_fonts,
    }));
    let frames = session.clone();
    let frame = Closure::<dyn FnMut()>::new(move || {
        host_step::run(&mut *frames.borrow_mut());
    });
    js_sys::Reflect::set(&host, &"frame".into(), &frame.into_js_value())?;
    let event = Closure::<dyn FnMut(JsValue)>::new(move |value| session.borrow_mut().event(value));
    js_sys::Reflect::set(&host, &"event".into(), &event.into_js_value())?;
    wake();
    Ok(())
}

impl Session {
    fn event(&mut self, value: JsValue) {
        match get(&value, "type").as_string().as_deref() {
            Some("colorScheme") => {
                self.app
                    .rt_mut()
                    .set_system_dark(get(&value, "dark").is_truthy());
            }
            Some("resize") => {
                self.viewport = Viewport::read(&value);
                self.app
                    .rt_mut()
                    .set_viewport(self.viewport.logical(), self.viewport.scale);
            }
            Some("shutdown") => {
                self.shared.quitting.store(true, Ordering::Release);
                self.app.run_on_quit_with_reason(crate::QuitReason::User);
                self.shared.close_host();
                return;
            }
            Some("visibility") => {
                self.shared.set_visible(get(&value, "visible").is_truthy());
                self.input.event(&mut *self.app, value);
            }
            _ => self.input.event(&mut *self.app, value),
        }
        wake();
    }

    fn schedule(&mut self, animating: bool) {
        let compositing = self.app.compositor_animating();
        let rt = self.app.rt_mut();
        rt.schedule_pending_wakes();
        if rt.take_urgent_frame()
            || rt.needs_commit()
            || common::wants_frame(rt, animating, compositing)
        {
            wake();
            return;
        }
        let delay = common::deadline(rt, None)
            .zip(rt.wall_start)
            .map(|(due, start)| (due - start.elapsed().as_secs_f64()) * 1000.);
        sleep_until(delay.unwrap_or(f64::INFINITY));
    }
}

impl FrameHost for Session {
    type Drawable = ();
    type Prepared = Surface;

    fn gate(&mut self) -> Gate {
        if self.shared.quitting.load(Ordering::Acquire) {
            return Gate::Skip;
        }
        super::warn_native_window(&self.shared.take_window());
        self.app.drain_updates();
        if !self.shared.is_visible() && self.surface.is_some() {
            self.app.covered_wake();
            self.input.sync(&mut *self.app);
            return Gate::Skip;
        }
        Gate::Draw
    }

    fn acquire(&mut self) -> Acquire<()> {
        Acquire::Ready(())
    }

    fn step_runtime(&mut self) -> StepInfo {
        let now = Instant::now();
        let mut info = common::step(&mut *self.app, &mut self.clock, now);
        info.update_ms = now.elapsed().as_secs_f64() * 1000.0;
        info
    }

    fn sync_after_step(&mut self, _: &mut StepInfo) {
        self.input.sync(&mut *self.app);
    }

    fn prepare_render(&mut self, _: (), info: &mut StepInfo) -> RenderPrep<Surface> {
        // Prepare the offscreen canvas before exposing it. Pending validation,
        // zero damage and rebuilds must not count as a presentation.
        let v = &self.viewport;
        match self
            .renderer
            .draw(&mut *self.app, v.width, v.height, v.scale, info)
        {
            Ok(Some(surface)) => RenderPrep::Ready(surface),
            Ok(None) => {
                self.schedule(info.animating);
                RenderPrep::Abort
            }
            Err(error) => {
                send("error", error.into());
                RenderPrep::Abort
            }
        }
    }

    fn render(&mut self, _: &mut Surface, _: &StepInfo) -> bool {
        self.app.compositor_animating()
    }

    fn submit_and_present(&mut self, surface: Surface, _: &StepInfo) -> Instant {
        if Some(surface) != self.surface {
            match surface {
                Surface::Gpu => send("gpu", JsValue::NULL),
                Surface::Cpu if self.surface == Some(Surface::Gpu) => send("cpu", JsValue::NULL),
                _ => {}
            }
        }
        if self.surface.is_none() {
            send("ready", JsValue::NULL);
            full_faces::fetch(
                std::mem::take(&mut self.late_fonts),
                false,
                Some(self.key.clone()),
                wake,
            );
        }
        self.surface = Some(surface);
        Instant::now()
    }

    fn present_targets(&mut self) -> (Option<&mut FrameClock>, &mut RuntimeCore) {
        (Some(&mut self.clock), self.app.rt_mut())
    }

    fn settle(&mut self, _: Instant, info: &StepInfo) {
        common::presented(self.app.rt_mut());
        self.app.inspect_frame();
        if let Some(mut ready) = self.ready.take() {
            let handle = crate::WindowHandle::new(&self.key);
            rune_core::web_promise::spawn_local(async move { ready(&handle) });
        }
        self.schedule(info.animating);
    }
}
