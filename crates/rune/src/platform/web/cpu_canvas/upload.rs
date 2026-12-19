//! Bounded dirty-rectangle uploads for both Canvas2D context types.

use wasm_bindgen::prelude::*;
use web_sys::ImageData;

use super::super::web_math::cpu_canvas::{dirty_rect_strip_slices, swizzle_bgra_strip_to_rgba};

#[wasm_bindgen(module = "/src/platform/web/cpu_canvas.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = putRgbaStrip)]
    fn put_rgba_strip(
        ctx: &JsValue,
        image: &ImageData,
        rgba_bytes: &[u8],
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) -> Result<bool, JsValue>;
}

pub(in super::super) enum UploadError {
    Convert,
    Put,
}

pub(in super::super) fn upload_rects(
    ctx: &JsValue,
    image: &ImageData,
    pixels: &[u8],
    rgba: &mut Vec<u8>,
    (w, h): (u32, u32),
    rects: &[[u32; 4]],
    max_rows: u32,
    transparent: bool,
    measure: bool,
) -> Result<(u64, f64), UploadError> {
    let mut px = 0u64;
    let mut swizzle_us = 0.0;
    for &rect in rects {
        for upload in dirty_rect_strip_slices(w, h, rect, max_rows) {
            let began = measure.then(crate::time::now);
            // Grow the scratch before wasm-bindgen creates its transient view of Wasm memory.
            let len = swizzle_bgra_strip_to_rgba(
                &pixels[upload.byte_start..upload.byte_end],
                w,
                upload.x0,
                upload.rw,
                upload.rh,
                transparent,
                rgba,
            );
            if let Some(t0) = began {
                swizzle_us += crate::time::now()
                    .saturating_duration_since(t0)
                    .as_secs_f64()
                    * 1e6;
            }
            let len = len.ok_or(UploadError::Convert)?;
            if !matches!(
                put_rgba_strip(
                    ctx,
                    image,
                    &rgba[..len],
                    upload.x0,
                    upload.y0,
                    upload.rw,
                    upload.rh
                ),
                Ok(true)
            ) {
                return Err(UploadError::Put);
            }
            px += u64::from(upload.rw) * u64::from(upload.rh);
        }
    }
    Ok((px, swizzle_us))
}
