//! File picker and inbound drag events forwarded by the document host.
use super::super::{
    app::{WebApp, WebAppExt as _},
    drop, file_dialog,
};
use crate::runtime::RuntimeCore;
use js_sys::{Array, Object, Reflect};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/platform/web/bridge.js")]
extern "C" {
    #[wasm_bindgen(js_name = adoptWorkerFiles)]
    fn adopt_worker_files(files: &JsValue, owner: &JsValue) -> Array;
    #[wasm_bindgen(js_name = cancelWorkerWrites)]
    pub(super) fn cancel_worker_writes(owner: &JsValue);
    #[wasm_bindgen(js_name = settlePickedFiles)]
    fn settle_picked_files(files: &Array);
    #[wasm_bindgen(js_name = settleWorkerWrite)]
    fn settle_worker_write(value: &JsValue);
}

fn set(value: &JsValue, key: &str, field: JsValue) {
    Reflect::set(value, &key.into(), &field).expect("plain file message object");
}

pub(super) fn flush(rt: &mut RuntimeCore) {
    file_dialog::flush_with(rt, |id, kind, multiple, filters, name, title| {
        let value = Object::new();
        for (key, field) in [
            ("kind", "pick".into()),
            ("id", id.into()),
            ("mode", kind.into()),
            ("multiple", multiple.into()),
            ("filters", filters.into()),
            ("name", name.into()),
            ("title", title.into()),
        ] {
            set(&value, key, field);
        }
        super::send("files", value.into());
    });
}

pub(super) fn receive(app: &mut dyn WebApp, value: JsValue) {
    let kind = super::get(&value, "kind").as_string().unwrap_or_default();
    if kind == "written" {
        settle_worker_write(&value);
        return;
    }
    let files = super::get(&value, "files");
    let adopted = Array::is_array(&files).then(|| {
        let adopted = adopt_worker_files(&files, &super::host());
        // Keep File objects out of the JSON conversion.
        set(&value, "files", adopted.clone().into());
        adopted
    });
    if let Ok(json) = js_sys::JSON::stringify(&value)
        && let Some(json) = json.as_string()
        && let Ok(event) = rune_json::parse_owned(&json)
    {
        if kind == "file_dialog" {
            file_dialog::handle_event(app.rt_mut(), &event);
        } else {
            drop_event(app, &kind, &event);
        }
    }
    if let Some(adopted) = adopted {
        settle_picked_files(&adopted);
    }
}

fn drop_event(app: &mut dyn WebApp, kind: &str, event: &rune_json::Value) {
    let rt = app.rt_mut();
    let at = drop::drag_point(rt, event);
    let mods = drop::drag_mods(event);
    let allowed = drop::parse_effect_allowed(event["allowed"].as_str());
    let changed = match kind {
        "file_drag_over" | "text_drag_over" => {
            let text = kind == "text_drag_over";
            if rt.dragging_files() && rt.dragging_text() == text {
                rt.drag_files_to_with(at, mods, allowed)
            } else {
                if text {
                    rt.drag_text_with(at, mods, allowed);
                } else {
                    rt.drag_file_handles_with(at, mods, allowed);
                }
                true
            }
        }
        "file_drag_leave" if rt.dragging_files() => {
            rt.drag_files_leave();
            true
        }
        "file_drop" => {
            rt.drop_file_handles_with(
                drop::claim_drop_handles(&event["files"]),
                at,
                mods,
                allowed,
                None,
            );
            true
        }
        "text_drop" => {
            let Some(text) = event["text"].as_str() else {
                return;
            };
            rt.drop_text_with(text, at, mods, allowed, None);
            true
        }
        _ => return,
    };
    if changed {
        app.frame(0.0);
        if app.rt().files_held() {
            app.frame(0.0);
        }
    }
    if matches!(kind, "file_drop" | "text_drop") {
        app.rt_mut().take_last_drop_claimed();
    }
    if kind.ends_with("_drag_over") {
        let resolved = app
            .rt()
            .drop_feedback()
            .and_then(|f| f.resolved_operation(mods));
        let value = Object::new();
        set(&value, "kind", "effect".into());
        set(&value, "effect", drop::format_drop_effect(resolved).into());
        set(
            &value,
            "drag",
            (event["drag"].as_u64().unwrap_or_default() as f64).into(),
        );
        super::send("files", value.into());
    }
}
