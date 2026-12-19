//! Streams the shared web mirror's keyed patches to the page.
use super::super::app::{WebApp, WebAppExt as _};
use crate::runtime::{RuntimeCore, web_a11y::A11yMirror, web_ext::*};
use wasm_bindgen::JsValue;

const CHUNK_BYTES: usize = 32 * 1024;
const MAX_PATCH_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
enum Transfer {
    #[default]
    Idle,
    AwaitingAck {
        remaining: String,
        offset: usize,
    },
}

#[derive(Default)]
pub(super) struct Accessibility {
    mirror: A11yMirror,
    transfer: Transfer,
    needs_snapshot: bool,
}

impl Accessibility {
    pub(super) fn sync(&mut self, rt: &RuntimeCore) {
        if !matches!(self.transfer, Transfer::Idle) {
            return;
        }
        let Some(patch) = rt.web_a11y_patch(&mut self.mirror) else {
            return;
        };
        let bounded = |patch: &str| (patch.len() <= MAX_PATCH_BYTES).then(|| patch.to_owned());
        let next = if self.needs_snapshot {
            // The page discarded an oversized mirror. Rebuild from a fresh baseline
            // once the runtime changes again so the next patch is self-contained.
            let mut mirror = A11yMirror::default();
            let next = rt.web_a11y_patch(&mut mirror).and_then(bounded);
            self.mirror = mirror;
            next
        } else {
            bounded(patch)
        };
        let oversized = next.is_none();
        let remaining = next.unwrap_or_else(|| "[]".into());
        self.needs_snapshot = oversized;
        self.send_chunk(remaining, 0);
    }

    fn send_chunk(&mut self, remaining: String, offset: usize) {
        let mut end = (offset + CHUNK_BYTES).min(remaining.len());
        while !remaining.is_char_boundary(end) {
            end -= 1;
        }
        let last = end == remaining.len();
        let value = js_sys::Object::new();
        js_sys::Reflect::set(
            &value,
            &"text".into(),
            &JsValue::from_str(&remaining[offset..end]),
        )
        .ok();
        js_sys::Reflect::set(&value, &"last".into(), &last.into()).ok();
        self.transfer = if last {
            Transfer::AwaitingAck {
                remaining: String::new(),
                offset: 0,
            }
        } else {
            Transfer::AwaitingAck {
                remaining,
                offset: end,
            }
        };
        super::send("accessibility", value.into());
    }

    pub(super) fn receive(&mut self, app: &mut dyn WebApp, value: JsValue) -> bool {
        let kind = super::get(&value, "kind").as_string().unwrap_or_default();
        if kind == "ack" {
            if let Transfer::AwaitingAck { remaining, offset } = std::mem::take(&mut self.transfer)
                && !remaining.is_empty()
            {
                self.send_chunk(remaining, offset);
            }
            self.sync(app.rt());
            return false;
        }
        if kind == "secure" {
            let key = super::get(&value, "key").as_string().unwrap_or_default();
            if let Some(text) = super::get(&value, "text").as_string() {
                app.rt_mut().web_secure(&key, text);
            }
            return true;
        }
        if let Ok(json) = js_sys::JSON::stringify(&value)
            && let Some(json) = json.as_string()
            && let Ok(event) = rune_json::parse_owned(&json)
        {
            match kind.as_str() {
                "key" => {
                    app.web_key(&event);
                }
                "field_blur" => {
                    app.rt_mut().web_field_blur_with_escape(
                        event["key"].as_str().unwrap_or_default(),
                        false,
                    );
                }
                _ => {
                    app.rt_mut().web_a11y_action(&event);
                }
            }
        }
        true
    }
}
