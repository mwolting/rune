//! Application and island surfaces for a dedicated worker. No document window or event loop.
use super::{
    app::{PendingApp, WebApp, WebAppExt as _},
    frame::common,
    full_faces,
    islands::PendingIsland,
    page_fonts, platform,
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

mod accessibility;
mod browser;
mod clipboard;
mod files;
mod input;
mod render;

#[wasm_bindgen(module = "/src/platform/web/worker/scheduler.js")]
extern "C" {
    pub(super) fn active() -> bool;
    fn host() -> JsValue;
    fn bind(surface: &JsValue, group: u64, frame: JsValue, event: JsValue);
    #[wasm_bindgen(js_name = mountIsland)]
    fn request_island(id: &str) -> js_sys::Promise;
    fn detach();
    #[wasm_bindgen(js_name = wakeGroup)]
    fn wake_group(group: u64);
    #[wasm_bindgen(js_name = sendTo)]
    fn send_to(surface: &JsValue, kind: &str, value: JsValue) -> bool;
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

struct PendingSurface {
    shared: Arc<crate::app::SharedCore>,
    window_key: String,
    font_urls: Vec<String>,
    late_font_urls: Vec<String>,
    on_demand_fonts: Vec<crate::text::LazyFont>,
    cpu_first: crate::CpuFirst,
    keep_awake: bool,
    inhibit_shortcuts: bool,
    confirm_leave: bool,
    on_ready: Option<crate::app::OnWindow>,
    on_frame_encoded: Option<crate::frame::encoded::OnFrameEncoded>,
    on_gpu_fallback: Option<crate::app::OnGpuFallback>,
    start: super::app::StartFn,
    children: Vec<PendingIsland>,
    island: Option<Island>,
}

struct Island {
    control: Arc<crate::app::IslandControl>,
    independent: bool,
}

pub(super) fn start(mut pending: PendingApp) -> Result<(), String> {
    if pending.document
        || !pending.initial_in_canvas.is_empty()
        || !pending.initial_overlays.is_empty()
    {
        return Err("Rune worker cannot mount document layouts or in-canvas windows".into());
    }
    super::segmenter::install();
    super::page::occupy(
        super::quitting(&pending.shared),
        pending.same_tab_router.take(),
    );
    crate::platform::web_history::set_live_page_url(super::current_url().as_deref());
    let pending = PendingSurface {
        shared: pending.shared,
        window_key: pending.window_key,
        font_urls: pending.font_urls,
        late_font_urls: pending.late_font_urls,
        on_demand_fonts: pending.on_demand_fonts,
        cpu_first: pending.cpu_first,
        keep_awake: pending.keep_awake,
        inhibit_shortcuts: pending.inhibit_shortcuts,
        confirm_leave: pending.confirm_leave,
        on_ready: pending.on_ready,
        on_frame_encoded: pending.on_frame_encoded,
        on_gpu_fallback: pending.on_gpu_fallback,
        start: pending.start,
        children: pending.initial_windows,
        island: None,
    };
    rune_core::web_promise::spawn_local(async move {
        if let Err(e) = load(pending, host()).await {
            send("error", format!("Rune worker setup failed: {e:?}").into());
        }
    });
    Ok(())
}

pub(super) fn mount_island(pending: PendingIsland) {
    let control = pending.control.clone();
    if control.is_closed() {
        return;
    }
    let surface = request_island(&pending.canvas_id);
    let pending = PendingSurface {
        shared: pending.shared,
        window_key: pending.window_key,
        font_urls: pending.font_urls,
        late_font_urls: pending.late_font_urls,
        on_demand_fonts: pending.on_demand_fonts,
        cpu_first: pending.cpu_first,
        keep_awake: pending.keep_awake,
        inhibit_shortcuts: pending.inhibit_shortcuts,
        confirm_leave: pending.confirm_leave,
        on_ready: pending.on_ready,
        on_frame_encoded: pending.on_frame_encoded,
        on_gpu_fallback: pending.on_gpu_fallback,
        start: pending.start,
        children: pending.extra_windows,
        island: Some(Island {
            control: pending.control,
            independent: pending.independent_shared,
        }),
    };
    rune_core::web_promise::spawn_local(async move {
        let surface = rune_core::web_promise::JsFuture::from(surface).await;
        let result = match surface {
            Ok(surface) => load(pending, surface).await,
            Err(error) => Err(error),
        };
        if let Err(error) = result {
            control.fail(format!("Rune island setup failed: {error:?}"));
        }
    });
}

async fn load(pending: PendingSurface, surface: JsValue) -> Result<(), JsValue> {
    let fonts = pending
        .font_urls
        .iter()
        .map(|url| (url.clone(), platform::fetch_bytes(url)))
        .collect::<Vec<_>>();
    let fonts = if fonts.is_empty() {
        Vec::new()
    } else {
        page_fonts::load_eager_fonts(
            fonts,
            pending.island.is_some(),
            page_fonts::begin_eager_batch(),
            &pending.shared.quitting,
            Some(&pending.window_key),
        )
        .await
        .ok_or_else(|| JsValue::from_str("font loading cancelled"))?
    };
    install(pending, fonts, surface)
}

#[derive(Clone, Copy, PartialEq)]
enum Surface {
    Cpu,
    Gpu,
}

struct Session {
    island: Option<Island>,
    app: Box<dyn WebApp>,
    shared: Arc<crate::app::SharedCore>,
    clock: FrameClock,
    frame_start: Instant,
    reports: crate::frame::encoded::FrameReports,
    viewport: Viewport,
    renderer: render::Renderer,
    accessibility: accessibility::Accessibility,
    input: input::Input,
    surface: Option<Surface>,
    key: String,
    ready: Option<crate::app::OnWindow>,
    late_fonts: Vec<String>,
}

fn install(mut pending: PendingSurface, fonts: Vec<Vec<u8>>, host: JsValue) -> Result<(), JsValue> {
    if get(&host, "closed").is_truthy() {
        return Err("surface closed before initialization".into());
    }
    let viewport = Viewport::read(&host);
    let cpu = get(&host, "cpu").dyn_into()?;
    let gpu = get(&host, "gpu").dyn_into()?;
    let shared = pending.shared.clone();
    let group = shared.id();
    let waker: crate::Waker = Arc::new(move || wake_group(group));
    if let Some(island) = &pending.island {
        island.control.connect(waker.clone());
        island.control.mark_mounted(true);
    }
    if pending
        .island
        .as_ref()
        .is_none_or(|island| island.independent)
    {
        shared.connect(waker.clone());
    }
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
    let mut app = (pending.start)(fonts, viewport.logical(), env, waker.clone(), waker).app;
    app.install_state_notify(Box::new(move |_| wake_group(group)));
    pending.children.extend(app.take_queued_web_islands());
    for child in pending.children {
        mount_island(child);
    }
    app.set_network_status(super::network::current_status());
    let now = Instant::now();
    let rt = app.rt_mut();
    rt.enable_live_page_url();
    rt.host.open_urls_natively = true;
    browser::preferences(rt, &host);
    if pending.keep_awake {
        rt.host.window_keep_awake = Some(true);
    }
    if pending.inhibit_shortcuts {
        rt.host.window_inhibit_shortcuts = Some(true);
    }
    if pending.confirm_leave {
        rt.host.confirm_leave.set(true);
    }
    super::input::configure_runtime_defaults(rt, now);
    crate::render::cpu_boot::attach_text(&mut rt.text.atlas);
    super::draw::sync_rt_cpu(rt, None);
    super::input::configure_input_policies(rt);
    let visible = get(&host, "visible").is_truthy();
    shared.set_visible(visible);
    app.with_driver(&mut |rt, driver| rt.set_live_visible(driver, visible));
    app.set_window_focus(get(&host, "focused").is_truthy());
    let session = Rc::new(RefCell::new(Session {
        island: pending.island,
        app,
        shared,
        clock: FrameClock::new(now),
        frame_start: now,
        reports: crate::frame::encoded::FrameReports::new(pending.on_frame_encoded, Some(&key)),
        viewport,
        renderer: render::Renderer::new(cpu, gpu, cpu_only, pending.on_gpu_fallback),
        accessibility: Default::default(),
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
    let event = Closure::<dyn FnMut(JsValue)>::new(move |value| session.borrow_mut().event(value));
    bind(&host, group, frame.into_js_value(), event.into_js_value());
    Ok(())
}

impl Session {
    fn event(&mut self, value: JsValue) {
        match get(&value, "type").as_string().as_deref() {
            Some("accessibility") => {
                let action = get(&value, "value");
                if !self.accessibility.receive(&mut *self.app, action) {
                    return;
                }
            }
            Some("browser") => browser::event(&mut *self.app, get(&value, "value")),
            Some("files") => files::receive(&mut *self.app, get(&value, "value")),
            Some("richClipboard") => self
                .input
                .clipboard_event(&mut *self.app, get(&value, "value")),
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
                files::cancel_worker_writes(&host());
                clipboard::close(&host());
                if let Some(island) = &self.island {
                    island.control.mark_mounted(false);
                    if !island.independent {
                        return;
                    }
                }
                self.shared.quitting.store(true, Ordering::Release);
                self.app.run_on_quit_with_reason(crate::QuitReason::User);
                self.shared.close_host();
                return;
            }
            Some("visibility") => {
                self.shared.set_visible(get(&value, "visible").is_truthy());
                self.input.event(&mut *self.app, value);
            }
            _ => {
                if let Some(at) = self.reports.stamp() {
                    self.reports.note_input_dispatch(at);
                }
                self.input.event(&mut *self.app, value);
            }
        }
        wake();
    }

    fn sync_host(&mut self) {
        for child in self.app.take_queued_web_islands() {
            mount_island(child);
        }
        self.input.sync(&mut *self.app);
        browser::flush(self.app.rt_mut(), self.island.is_none());
        files::flush(self.app.rt_mut());
        self.accessibility.sync(self.app.rt());
    }

    fn schedule(&mut self, animating: bool) {
        let compositing = self.app.compositor_animating();
        let rt = self.app.rt_mut();
        rt.schedule_pending_wakes();
        let deadline = if !self.shared.is_visible() {
            // Covered windows service app timers but never tick presentation animations.
            rt.wake_deadline()
                .map(|due| super::web_math::web_hidden_timer_target(due, rt.polled_at()))
        } else if rt.take_urgent_frame()
            || rt.needs_commit()
            || common::wants_frame(rt, animating, compositing)
        {
            wake();
            return;
        } else {
            common::deadline(rt, None)
        };
        let delay = deadline
            .zip(rt.wall_start)
            .map(|(due, start)| (due - start.elapsed().as_secs_f64()) * 1000.);
        sleep_until(delay.unwrap_or(f64::INFINITY));
    }
}

impl FrameHost for Session {
    type Drawable = ();
    type Prepared = Surface;

    fn gate(&mut self) -> Gate {
        if let Some(island) = &self.island {
            if island.control.is_closed() || self.shared.quitting.load(Ordering::Acquire) {
                detach();
                return Gate::Skip;
            }
            if island.control.take_redraw_requested() {
                self.app.rt_mut().invalidate();
            }
            self.app
                .drain_island_updates_checked(island.control.id(), &|| !island.control.is_closed());
        } else {
            super::warn_native_window(&self.shared.take_window());
            self.app.drain_updates();
        }
        self.app.sync_shared_state();
        if self.shared.quitting.load(Ordering::Acquire) {
            return Gate::Skip;
        }
        if !self.shared.is_visible() && self.surface.is_some() {
            self.reports.clear_input();
            self.app.covered_wake();
            self.sync_host();
            self.schedule(false);
            return Gate::Skip;
        }
        Gate::Draw
    }

    fn acquire(&mut self) -> Acquire<()> {
        Acquire::Ready(())
    }

    fn step_runtime(&mut self) -> StepInfo {
        let now = Instant::now();
        self.frame_start = now;
        self.reports.latch_input();
        let mut info = common::step(&mut *self.app, &mut self.clock, now);
        info.update_ms = now.elapsed().as_secs_f64() * 1000.0;
        info
    }

    fn sync_after_step(&mut self, _: &mut StepInfo) {
        self.sync_host();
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
                self.reports.clear_input();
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

    fn settle(&mut self, submitted: Instant, info: &StepInfo) {
        if self.reports.wanted() {
            self.reports.set_cache_counts(self.app.rt().cache_counts());
            self.reports
                .drawn(Some(submitted), None, self.frame_start, info.update_ms);
        }
        common::presented(self.app.rt_mut());
        self.app.inspect_frame();
        if let Some(mut ready) = self.ready.take() {
            let handle = crate::WindowHandle::new(&self.key);
            rune_core::web_promise::spawn_local(async move { ready(&handle) });
        }
        self.schedule(info.animating);
    }
}
