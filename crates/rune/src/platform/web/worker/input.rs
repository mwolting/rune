//! Dispatches the page's input messages into the worker-owned runtime.

use rune_window::dpi::PhysicalPosition;
use rune_window::event::{DeviceId, MouseButton, MouseScrollDelta, Touch, TouchPhase};
use rune_window::keyboard::ModifiersState;
use wasm_bindgen::JsValue;

use super::super::{
    app::{WebApp, WebAppExt as _},
    input, platform, pointer_telemetry, web_math,
};
use super::{get, send};
use crate::el::PointerTelemetry;
use crate::input::host_events;
use crate::input::key_table::{key_from_dom, physical_key_from_dom};
use crate::runtime::web_ext::*;
use crate::{
    Cursor, GesturePhase, Ime, Key, KeyEvent, Mods, PointerButton, PointerKind, PointerMetrics,
};
use rune_host::input::cursor::{os, web::WebCursorCache};

#[derive(Default, PartialEq, Eq)]
enum Composition {
    #[default]
    Idle,
    Active,
}

#[derive(Default)]
pub(super) struct Input {
    mods: ModifiersState,
    control_click: bool,
    composition: Composition,
    cursor: Option<Cursor>,
    cursor_images: Option<WebCursorCache>,
    text_input: Option<bool>,
    mirror: crate::runtime::web_runtime::Mirror,
    revision: u32,
    caret: Option<[f32; 4]>,
    clipboard: super::clipboard::Clipboard,
}

impl Input {
    pub(super) fn event(&mut self, app: &mut dyn WebApp, event: JsValue) {
        match get(&event, "type").as_string().as_deref() {
            Some("pointermove") => self.pointer(app, &event, TouchPhase::Moved),
            Some("pointerdown") => self.pointer(app, &event, TouchPhase::Started),
            Some("pointerup") => self.pointer(app, &event, TouchPhase::Ended),
            Some("pointercancel") => self.pointer(app, &event, TouchPhase::Cancelled),
            Some("pointerleave") => {
                if get(&event, "pointerType").as_string().as_deref() != Some("touch") {
                    app.rt_mut().observe_pointer_leave();
                }
            }
            Some("selection")
                if get(&event, "revision").as_f64() == Some(self.revision as f64)
                    && self.composition == Composition::Idle
                    && !self.mirror.secure =>
            {
                let anchor = get(&event, "anchor").as_f64().unwrap_or_default() as u32;
                let focus = get(&event, "focus").as_f64().unwrap_or_default() as u32;
                let selection = rune_json::json!({
                    "kind": "selection", "key": self.mirror.key.as_str(), "base": self.mirror.base,
                    "expected": self.mirror.text.as_str(), "anchor": anchor, "focus": focus
                });
                app.web_edit(&selection, &mut self.mirror);
            }
            Some("wheel") => self.wheel(app, &event),
            Some(kind @ ("keydown" | "keyup")) => self.key(app, &event, kind == "keydown"),
            Some(
                kind @ ("compositionstart" | "compositionupdate" | "compositionend" | "input"),
            ) => {
                self.text(app, &event, kind);
            }
            Some("focus") => {
                if let Some(focused) = get(&event, "focused").as_bool() {
                    self.focus(app, focused);
                }
            }
            Some("visibility") => {
                if let Some(visible) = get(&event, "visible").as_bool() {
                    self.visibility(app, visible);
                }
            }
            _ => {}
        }
    }

    pub(super) fn clipboard_event(&mut self, app: &mut dyn WebApp, value: JsValue) {
        match get(&value, "kind").as_string().as_deref() {
            Some("paste") => self.clipboard.paste(app.rt_mut(), &value),
            Some(kind @ ("copy" | "cut")) => {
                let secure = app.rt().focused_ime_is_secure();
                self.clipboard.copy(&value, secure);
                if secure {
                    return;
                }
                let mac = app.rt().key_platform().mac();
                app.rt_mut().key(KeyEvent {
                    key: Key::Command(if kind == "cut" { 'x' } else { 'c' }),
                    mods: crate::input::key_table::web_mods(false, !mac, false, mac),
                });
            }
            Some("result") => self.clipboard.reply(&value),
            _ => {}
        }
    }

    fn modifiers(&mut self, app: &mut dyn WebApp, event: &JsValue) -> Mods {
        let next = host_events::modifiers_from_flags(
            flag(event, "shiftKey"),
            flag(event, "ctrlKey"),
            flag(event, "altKey"),
            flag(event, "metaKey"),
        );
        app.sync_modifiers(&mut self.mods, next);
        crate::window::map_mods(self.mods)
    }

    fn pointer(&mut self, app: &mut dyn WebApp, event: &JsValue, phase: TouchPhase) {
        let mods = self.modifiers(app, event);
        let kind = match get(event, "pointerType").as_string().as_deref() {
            Some("touch") => PointerKind::Touch,
            Some("pen") => PointerKind::Pen,
            _ => PointerKind::Mouse,
        };
        if phase == TouchPhase::Cancelled && kind != PointerKind::Touch {
            host_events::pointer_cancel(app.rt_mut(), &mut self.control_click, false);
            return;
        }
        let Some((x, y)) = point(event) else { return };
        let telemetry = telemetry(event, kind, app.rt().zoom());
        if kind == PointerKind::Touch {
            let scale = f64::from(app.rt().window_scale());
            let touch = Touch {
                device_id: DeviceId::dummy(),
                phase,
                location: PhysicalPosition::new(f64::from(x) * scale, f64::from(y) * scale),
                force: None,
                id: telemetry.id,
            };
            app.touch_at_with(&touch, app.rt().input_clock(), Some(telemetry));
            return;
        }

        pointer_telemetry::with_pointer_telemetry(app, Some(telemetry), |app| {
            if phase == TouchPhase::Moved {
                app.with_driver(&mut |rt, driver| {
                    rt.observe_window_pointer(driver, x, y);
                });
            } else if let Some(button) = pointer_button(event) {
                let pressed = phase == TouchPhase::Started;
                if let Some((x, y)) = app.map_window_point(x, y) {
                    let input = host_events::MouseButtonInput {
                        x,
                        y,
                        button,
                        pressed,
                        mods,
                        ctrl_click_is_secondary: app.rt().key_platform().mac(),
                        queue_mods_on_primary_down: true,
                    };
                    app.mouse_button(input, &mut self.control_click);
                } else if !pressed {
                    let secondary =
                        button == PointerButton::Primary && std::mem::take(&mut self.control_click);
                    app.release_off_plane(if secondary {
                        PointerButton::Secondary
                    } else {
                        button
                    });
                }
            }
        });
    }

    fn wheel(&mut self, app: &mut dyn WebApp, event: &JsValue) {
        let mods = self.modifiers(app, event);
        let (Some((x, y)), Some(dx), Some(dy)) = (
            point(event),
            number(event, "deltaX"),
            number(event, "deltaY"),
        ) else {
            return;
        };
        // The DOM reports scroll direction. Rune reports the direction content moves.
        let (dx, dy) = (-dx, -dy);
        let mode = number(event, "deltaMode").unwrap_or(0.0);
        app.with_driver(&mut |rt, driver| {
            let Some((vx, vy)) = rt.map_window_point(driver, x, y) else {
                return;
            };
            rt.observe_pointer(driver, vx, vy);
            let mac = rt.key_platform().mac();
            let input = if mode == 2.0 {
                input::page_wheel_input(rt, dx, dy, mods, mac)
            } else {
                let delta = if mode == 1.0 {
                    MouseScrollDelta::LineDelta(dx, dy)
                } else {
                    MouseScrollDelta::PixelDelta(PhysicalPosition::new(
                        f64::from(dx),
                        f64::from(dy),
                    ))
                };
                host_events::web_mouse_wheel_input(
                    delta,
                    GesturePhase::Moved,
                    1.0,
                    mods,
                    mac,
                    rt.wheel_line().unwrap_or(crate::runtime::LINE_POINTS),
                )
            };
            host_events::web_wheel(rt, input, false, false);
        });
    }

    fn key(&mut self, app: &mut dyn WebApp, event: &JsValue, pressed: bool) {
        let mods = self.modifiers(app, event);
        let name = get(event, "key").as_string().unwrap_or_default();
        let physical = get(event, "code")
            .as_string()
            .as_deref()
            .and_then(physical_key_from_dom);
        let text_proxy = flag(event, "textInput");
        let composing = flag(event, "isComposing") || self.composition == Composition::Active;
        let base = crate::window::web_key_base_str(&name, mods);
        let logical = (!composing)
            .then(|| {
                let key = match key_from_dom(&name)? {
                    Key::Text(ref text) if mods.cmd && text != " " => {
                        let ch = text.chars().next()?;
                        let ch = if ch.is_ascii() {
                            ch
                        } else {
                            physical.and_then(crate::shortcuts::us_char).unwrap_or(ch)
                        };
                        Key::Command(ch.to_ascii_lowercase())
                    }
                    Key::Text(_) if text_proxy && !mods.cmd => return None,
                    key => key,
                };
                let ev = KeyEvent { key, mods };
                // Native clipboard events own these shortcuts. Keep observing the physical key.
                (!matches!(
                    ev.edit_command_on(app.rt().key_platform()),
                    Some('c' | 'v' | 'x')
                ))
                .then_some(ev)
            })
            .flatten();
        let repeat = flag(event, "repeat");
        let mut input = Some(host_events::KeyInput {
            physical,
            logical,
            base,
            mods,
            pressed,
            repeat,
            unhandled: None,
            text: None,
            consumed_mods: Mods::default(),
        });
        app.with_driver(&mut |rt, driver| {
            if let Some(input) = input.take() {
                host_events::keyboard_core(rt, driver, input);
            }
        });
    }

    fn text(&mut self, app: &mut dyn WebApp, event: &JsValue, kind: &str) {
        let rt = app.rt_mut();
        let text = || get(event, "text").as_string().unwrap_or_default();
        match kind {
            "compositionstart" => self.composition = Composition::Active,
            "compositionupdate" if self.composition == Composition::Active => {
                if !rt.focused_ime_is_secure() {
                    let text = text();
                    let end = text.len();
                    let caret = (end != 0).then_some((end, end));
                    rt.ime(Ime::Preedit(text, caret, Vec::new()));
                }
            }
            "compositionend" if self.composition == Composition::Active => {
                self.composition = Composition::Idle;
                let text = text();
                if text.is_empty() {
                    rt.ime(Ime::Preedit(text, None, Vec::new()));
                } else if rt.focused_ime_is_secure() {
                    rt.key(KeyEvent {
                        key: Key::Text(text),
                        mods: Mods::default(),
                    });
                } else {
                    rt.ime(Ime::Commit(text));
                }
            }
            "input" if self.composition == Composition::Idle => {
                let text = text();
                if !text.is_empty() {
                    if rt.web_has_app_ime() {
                        rt.ime(Ime::Commit(text));
                    } else {
                        rt.key(KeyEvent {
                            key: Key::Text(text),
                            mods: Mods::default(),
                        });
                    }
                }
            }
            _ => {}
        }
    }

    fn focus(&mut self, app: &mut dyn WebApp, focused: bool) {
        app.set_window_focus(focused);
        if !focused {
            self.composition = Composition::Idle;
            input::reset_on_blur(app.rt_mut(), &mut self.mods, &mut self.control_click);
        }
    }

    fn visibility(&mut self, app: &mut dyn WebApp, visible: bool) {
        app.with_driver(&mut |rt, driver| {
            let changed = rt.live_visible() != visible;
            rt.set_live_visible(driver, visible);
            if changed {
                if visible {
                    rt.settle_reveal();
                } else {
                    self.composition = Composition::Idle;
                    host_events::hide_reset(rt, &mut self.mods, &mut self.control_click);
                }
            }
        });
    }

    pub(super) fn sync(&mut self, app: &mut dyn WebApp) {
        let rt = app.rt_mut();
        let cursor = if rt.pointer().is_some() && !rt.pointer_left() {
            rt.cursor()
        } else {
            Cursor::Default
        };
        if self.cursor != Some(cursor) {
            self.cursor = Some(cursor);
            let css = match cursor {
                Cursor::Hidden => JsValue::from_str("none"),
                Cursor::Image(image) => {
                    let (css, _) = self
                        .cursor_images
                        .get_or_insert_with(WebCursorCache::new)
                        .get(image, platform::object_url, platform::revoke_url);
                    JsValue::from_str(css.as_deref().unwrap_or("default"))
                }
                cursor => JsValue::from_str(os::icon(cursor).name()),
            };
            send("cursor", css);
        }

        let dismiss = rt.take_keyboard_dismiss_request();
        let text_input = !dismiss && rt.live_visible() && rt.web_has_text_proxy_focus();
        let (reset, caret) = host_events::ime_sync_state(rt);
        if !text_input {
            self.caret = None;
            self.mirror = Default::default();
        } else {
            if self.caret != caret {
                self.caret = caret;
                if let Some([x, y, w, h]) = caret {
                    let rect = js_sys::Object::new();
                    for (key, n) in [("x", x), ("y", y), ("w", w), ("h", h)] {
                        let _ = js_sys::Reflect::set(&rect, &key.into(), &n.into());
                    }
                    send("caret", rect.into());
                }
            }
            if self.composition == Composition::Idle || reset {
                let step = rt.web_context_step(&mut self.mirror, reset);
                if step.sync_mirror || step.cancel_ime || self.text_input != Some(true) {
                    if step.cancel_ime {
                        self.composition = Composition::Idle;
                    }
                    self.revision = self.revision.wrapping_add(1);
                    let m = &self.mirror;
                    let packet = js_sys::Object::new();
                    for (key, value) in [
                        ("revision", self.revision.into()),
                        (
                            "text",
                            JsValue::from_str(if m.secure { "" } else { &m.text }),
                        ),
                        ("anchor", m.anchor.into()),
                        ("focus", m.focus.into()),
                        ("secure", m.secure.into()),
                        ("reset", step.cancel_ime.into()),
                        ("mode", m.input_mode.as_html().into()),
                        (
                            "autocomplete",
                            m.autofill.map_or("off", crate::Autofill::as_html).into(),
                        ),
                    ] {
                        let _ = js_sys::Reflect::set(&packet, &key.into(), &value);
                    }
                    send("mirror", packet.into());
                }
            }
        }
        if self.text_input != Some(text_input) {
            self.text_input = Some(text_input);
            send("textInput", JsValue::from_bool(text_input));
        }
        self.clipboard.flush(rt);
    }
}

fn flag(event: &JsValue, key: &str) -> bool {
    get(event, key).as_bool().unwrap_or(false)
}

fn number(event: &JsValue, key: &str) -> Option<f32> {
    get(event, key)
        .as_f64()
        .map(|n| n as f32)
        .filter(|n| n.is_finite())
}

fn point(event: &JsValue) -> Option<(f32, f32)> {
    Some((number(event, "x")?, number(event, "y")?))
}

fn pointer_button(event: &JsValue) -> Option<PointerButton> {
    let button = get(event, "button").as_f64()?;
    if button < 0.0 || button > f64::from(u16::MAX) || button.fract() != 0.0 {
        return None;
    }
    let button = match button as u16 {
        0 => MouseButton::Left,
        1 => MouseButton::Middle,
        2 => MouseButton::Right,
        3 => MouseButton::Back,
        4 => MouseButton::Forward,
        button => MouseButton::Other(button),
    };
    Some(crate::window::pointer_button(button))
}

fn telemetry(event: &JsValue, kind: PointerKind, zoom: f32) -> PointerTelemetry {
    let raw_id = get(event, "pointerId").as_f64().unwrap_or_default() as i32;
    let id = web_math::pointer_telemetry::normalize_web_pointer_id_i32(raw_id);
    if kind == PointerKind::Mouse {
        return PointerTelemetry::mouse_with_id(id);
    }
    let axis = |key| number(event, key).unwrap_or_default();
    let mut metrics = PointerMetrics::new()
        .with_pressure(axis("pressure"))
        .with_tilt(axis("tiltX"), axis("tiltY"))
        .with_twist(axis("twist"))
        .with_tangential_pressure(axis("tangentialPressure"));
    if let (Some(w), Some(h)) = (number(event, "width"), number(event, "height")) {
        metrics = metrics.with_contact_size(w, h).div_contact_size(zoom);
    }
    if kind == PointerKind::Pen {
        let buttons = axis("buttons") as u16;
        metrics = metrics
            .with_eraser(buttons & 32 != 0)
            .with_barrel(buttons & 2 != 0);
    }
    PointerTelemetry {
        kind,
        id,
        metrics: Some(metrics),
    }
}
