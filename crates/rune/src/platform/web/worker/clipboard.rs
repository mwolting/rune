//! Routes clipboard operations through the document while keeping runtime policy in the web client.

use super::{get, send, wake};
use crate::clipboard::{Client, MAX_IMAGE_BYTES, WebOps};
use crate::runtime::RuntimeCore;
use js_sys::{Function, Object, Promise, Reflect, Uint8Array};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/platform/web/bridge.js")]
extern "C" {
    #[wasm_bindgen(js_name = offerFiles)]
    fn offer_files(files: &JsValue) -> JsValue;
    #[wasm_bindgen(js_name = settleFiles)]
    fn settle_files(files: &JsValue);
    #[wasm_bindgen(js_name = pastedImage)]
    fn pasted_image(handle: &JsValue, max: u32) -> Promise;
}

thread_local! {
    static NEXT: Cell<u32> = const { Cell::new(0) };
    static NATIVE_COPY: Cell<Option<u32>> = const { Cell::new(None) };
    static PENDING: RefCell<BTreeMap<u32, (JsValue, Function, Function)>> = const { RefCell::new(BTreeMap::new()) };
}

fn set(obj: &Object, key: &str, value: &JsValue) {
    Reflect::set(obj, &key.into(), value).expect("clipboard packet field");
}

fn packet(kind: &str) -> Object {
    let packet = Object::new();
    set(&packet, "kind", &kind.into());
    packet
}

pub(super) fn close(surface: &JsValue) {
    PENDING.with_borrow_mut(|pending| {
        pending.retain(|_, (owner, _, reject)| {
            if owner != surface {
                return true;
            }
            let _ = reject.call1(&JsValue::UNDEFINED, &"Clipboard host closed".into());
            false
        })
    });
}

fn request(surface: JsValue, packet: Object) -> Promise {
    Promise::new(&mut |resolve, reject| {
        let id = NEXT.with(|slot| {
            let id = slot.get().wrapping_add(1);
            slot.set(id);
            id
        });
        set(&packet, "id", &id.into());
        let accepted = PENDING.with_borrow_mut(|pending| {
            if pending.len() >= 64 {
                return false;
            }
            pending.insert(id, (surface.clone(), resolve, reject.clone()));
            true
        });
        if accepted {
            if !super::send_to(&surface, "richClipboard", packet.clone().into()) {
                PENDING.with_borrow_mut(|pending| pending.remove(&id));
                let _ = reject.call1(&JsValue::UNDEFINED, &"Clipboard request rejected".into());
            }
        } else {
            let _ = reject.call1(&JsValue::UNDEFINED, &"Too many clipboard requests".into());
        }
    })
}

fn read(rich: bool, image: bool, max: u32) -> Promise {
    let packet = packet("read");
    set(&packet, "rich", &rich.into());
    set(&packet, "image", &image.into());
    set(&packet, "max", &max.into());
    request(super::host(), packet)
}

fn write(text: &str, html: &str, png: &[u8]) -> Promise {
    let packet = packet("write");
    set(&packet, "text", &text.into());
    set(&packet, "html", &html.into());
    if !png.is_empty() {
        set(&packet, "png", &Uint8Array::from(png).into());
    }
    if let Some(native) = NATIVE_COPY.take() {
        set(&packet, "native", &native.into());
    }
    request(super::host(), packet)
}

fn write_image(extract: &Function, check: &Function, _: u32) -> Promise {
    let surface = super::host();
    let extract = extract.clone();
    let check = check.clone();
    let native = NATIVE_COPY.take();
    js_sys::futures::future_to_promise(async move {
        let value = extract.call1(&JsValue::UNDEFINED, &JsValue::FALSE)?;
        let png = get(&value, "png");
        if png.is_undefined()
            || check.call1(&JsValue::UNDEFINED, &"".into())?.as_bool() != Some(true)
        {
            cancel(native);
            return Err("Clipboard image encoding failed".into());
        }
        let packet = packet("write");
        set(&packet, "text", &"".into());
        set(&packet, "html", &"".into());
        set(&packet, "png", &png);
        if let Some(native) = native {
            set(&packet, "native", &native.into());
        }
        rune_core::web_promise::JsFuture::from(request(surface, packet)).await
    })
}

fn cancel(native: Option<u32>) {
    if let Some(native) = native {
        let packet = packet("cancel");
        set(&packet, "native", &native.into());
        send("richClipboard", packet.into());
    }
}

pub(super) struct Clipboard {
    client: Client,
    native: Option<u32>,
}

impl Default for Clipboard {
    fn default() -> Self {
        let mut client = Client::default();
        client.connect(Arc::new(wake));
        client.set_web_ops(WebOps {
            read,
            write,
            write_image,
        });
        Self {
            client,
            native: None,
        }
    }
}

impl Clipboard {
    pub(super) fn copy(&mut self, value: &JsValue, secure: bool) {
        let native = get(value, "native").as_f64().map(|id| id as u32);
        if secure {
            cancel(native);
        } else {
            cancel(std::mem::replace(&mut self.native, native));
        }
    }

    pub(super) fn flush(&mut self, rt: &mut RuntimeCore) {
        self.client.receive_core(rt);
        NATIVE_COPY.set(self.native.take());
        self.client.flush_core(rt);
        cancel(NATIVE_COPY.take());
    }

    pub(super) fn reply(&self, value: &JsValue) {
        let Some(id) = get(value, "id").as_f64() else {
            return;
        };
        let Some((_, resolve, reject)) =
            PENDING.with_borrow_mut(|pending| pending.remove(&(id as u32)))
        else {
            return;
        };
        if let Some(error) = get(value, "error").as_string() {
            let _ = reject.call1(&JsValue::UNDEFINED, &error.into());
        } else {
            let _ = resolve.call1(&JsValue::UNDEFINED, &get(value, "data"));
        }
    }

    pub(super) fn paste(&self, rt: &mut RuntimeCore, value: &JsValue) {
        let text = get(value, "text").as_string().unwrap_or_default();
        let html = get(value, "html").as_string().unwrap_or_default();
        let files = get(value, "files");
        let image = get(value, "image");
        if rt.focused_ime_is_secure() {
            if !text.is_empty() {
                rt.paste(text);
            }
            return;
        }
        let mut content = crate::ClipboardContent::new(text);
        if !html.is_empty() {
            content = content.with_html(html);
        }
        let offered = offer_files(&files);
        if let Some(json) = js_sys::JSON::stringify(&offered)
            .ok()
            .and_then(|v| v.as_string())
            && let Ok(files) = rune_json::parse_owned(&json)
        {
            content = content.with_web_files(crate::clipboard::web_file::from_event(&files));
        }
        settle_files(&offered);
        let png = (!image.is_undefined()).then(|| {
            move || {
                let handle = Object::new();
                set(&handle, "image", &image);
                pasted_image(&handle.into(), MAX_IMAGE_BYTES as u32)
            }
        });
        self.client.paste_event_core(rt, content, png);
    }
}
