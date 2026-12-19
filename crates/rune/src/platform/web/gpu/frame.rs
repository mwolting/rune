//! GPU frame operations shared by page and worker canvases.

use rune_render_core::draw::TrackedEncoder;

use crate::{
    frame::host_step,
    render::{Gpu, Renderer},
    runtime::RuntimeCore,
};

use super::super::app::{CompositorFrame, WebApp};

pub(in crate::platform::web) fn prepare_resources(
    renderer: &mut Renderer,
    gpu: &Gpu,
    rt: &mut RuntimeCore,
    size: (u32, u32),
) {
    renderer.upload_images(&gpu.device, &gpu.queue, &mut rt.images);
    #[cfg(feature = "native-surface")]
    crate::render::runtime_hooks::prepare_gpu_surfaces(renderer, &gpu.device, &gpu.queue, rt, size);
    #[cfg(not(feature = "native-surface"))]
    let _ = size;
}

pub(in crate::platform::web) fn watch_shaders(
    renderer: &mut Renderer,
    gpu: &Gpu,
    rt: &mut RuntimeCore,
) {
    renderer.set_frame_wake(rt.live_wake());
    host_step::watch_element_shaders(renderer, gpu, rt);
}

pub(in crate::platform::web) fn target_view(
    frame: &rune_gpu::SurfaceTexture,
    surface_format: rune_gpu::TextureFormat,
    render_format: rune_gpu::TextureFormat,
) -> rune_gpu::TextureView {
    frame.texture.create_view(&rune_gpu::TextureViewDescriptor {
        format: (render_format != surface_format).then_some(render_format),
        ..Default::default()
    })
}

pub(in crate::platform::web) struct Params {
    pub(in crate::platform::web) size: (u32, u32),
    pub(in crate::platform::web) dt: f64,
    pub(in crate::platform::web) update_ms: f64,
    pub(in crate::platform::web) allow_compositor: bool,
}

/// Encodes the frame and returns whether the compositor is still animating.
pub(in crate::platform::web) fn encode(
    renderer: &mut Renderer,
    gpu: &Gpu,
    app: &mut dyn WebApp,
    encoder: &mut TrackedEncoder,
    target: &rune_gpu::TextureView,
    params: Params,
) -> bool {
    let Params {
        size,
        dt,
        update_ms,
        allow_compositor,
    } = params;
    if app.has_compositor() && allow_compositor {
        app.render_compositor(CompositorFrame {
            device: &gpu.device,
            queue: &gpu.queue,
            encoder,
            target,
            format: renderer.format(),
            size,
            dt,
            update_ms,
            ui: renderer,
        })
    } else {
        let rt = app.rt_mut();
        let clear = rt.clear_color_for([size.0 as f32, size.1 as f32]);
        host_step::draw_ui(renderer, gpu, encoder, target, rt, size, clear);
        false
    }
}

/// Submits the tracked encoder if the device survived encoding.
pub(in crate::platform::web) fn submit(
    renderer: &Renderer,
    gpu: &Gpu,
    mut encoder: TrackedEncoder,
    before_submit: impl FnOnce(&mut rune_gpu::CommandEncoder),
) -> bool {
    if gpu.is_lost() {
        return false;
    }
    before_submit(encoder.encoder_mut());
    renderer.core.submit_tracked(&gpu.queue, encoder);
    true
}
