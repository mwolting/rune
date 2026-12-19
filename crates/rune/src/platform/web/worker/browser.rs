//! Browser preferences, navigation and window commands for a worker surface.
use super::super::app::WebAppExt as _;
use super::{WebApp, get, send};
use crate::{el::FullScreenRequest, runtime::RuntimeCore};
use wasm_bindgen::JsValue;

pub(super) fn preferences(rt: &mut RuntimeCore, event: &JsValue) {
    rt.set_system_reduced_motion(get(event, "reduced").is_truthy());
    rt.set_system_reduced_transparency(get(event, "reducedTransparency").is_truthy());
    rt.set_system_increased_contrast(get(event, "increased").is_truthy());
}

pub(super) fn event(app: &mut dyn WebApp, event: JsValue) {
    match get(&event, "kind").as_string().as_deref() {
        Some("location") => {
            let Some(href) = get(&event, "href").as_string() else {
                return;
            };
            crate::platform::web_history::set_live_page_url(Some(&href));
            match get(&event, "source").as_string().as_deref() {
                Some("pop") => {
                    app.apply_popstate(&href);
                }
                Some("hash") => {
                    app.apply_url_change(&href);
                }
                _ => {
                    app.rt_mut().sync_programmatic_url(&href);
                }
            }
        }
        Some("network") => {
            app.set_network_status(super::super::network::current_status());
        }
        Some("fullscreen") => {
            app.rt_mut()
                .set_full_screen(get(&event, "active").is_truthy());
        }
        Some("preferences") => preferences(app.rt_mut(), &event),
        Some("shortcuts_inhibit") => {
            if let Ok(json) = js_sys::JSON::stringify(&event)
                && let Some(json) = json.as_string()
                && let Ok(event) = rune_json::parse_owned(&json)
            {
                super::super::web_math::platform_events::apply_shortcuts_inhibit(
                    app.rt_mut(),
                    &event,
                );
            }
        }
        _ => {}
    }
}

pub(super) fn command(kind: &str, value: JsValue) {
    let packet = js_sys::Object::new();
    let key = if kind == "title" { "title" } else { "active" };
    let _ = js_sys::Reflect::set(&packet, &"kind".into(), &kind.into());
    let _ = js_sys::Reflect::set(&packet, &key.into(), &value);
    send("browser", packet.into());
}

pub(super) fn flush(rt: &mut RuntimeCore, primary: bool) {
    rt.refuse_user_presence();
    if let Some(request) = rt.take_full_screen_request() {
        command(
            "fullscreen",
            match request {
                FullScreenRequest::Set(active) => active.into(),
                FullScreenRequest::Toggle => JsValue::NULL,
            },
        );
    }
    if let Some(active) = rt.host.window_keep_awake.take() {
        command("awake", active.into());
    }
    if let Some(active) = rt.host.window_inhibit_shortcuts.take() {
        command("inhibit", active.into());
    }
    if let Some(&active) = rt.host.confirm_leave.take_change() {
        command("confirm", active.into());
    }
    if let Some(title) = rt.host.window_title.take_change()
        && primary
    {
        command("title", JsValue::from_str(title));
    }
}
