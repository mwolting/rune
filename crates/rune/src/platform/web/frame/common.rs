//! Frame policy shared by the document (including islands) and worker hosts.
use super::super::{
    app::{WebApp, WebAppExt as _},
    web_math,
};
use crate::{
    frame::{clock::FrameClock, host_step::StepInfo},
    runtime::RuntimeCore,
    time::Instant,
};

pub(in crate::platform::web) fn step(
    app: &mut dyn WebApp,
    clock: &mut FrameClock,
    now: Instant,
) -> StepInfo {
    let (animating, dt) = app.clock_advance(clock, now);
    StepInfo {
        runtime_animating: animating,
        animating,
        dt,
        update_ms: 0.0,
        presents_at: None,
    }
}

pub(in crate::platform::web) fn wants_frame(
    rt: &RuntimeCore,
    animating: bool,
    compositing: bool,
) -> bool {
    web_math::handover_machine::web_wants_frame(
        animating || rt.tooltip_fading(),
        rt.has_pending_input(),
        rt.live_pending(),
        compositing,
    ) || rt.text.has_retired_paragraphs()
        || rt.retained_present_animating()
}

pub(in crate::platform::web) fn presented(rt: &mut RuntimeCore) {
    for id in rt.take_after_presented() {
        rt.answer_after_presented(id, crate::PresentedOutcome::Presented(None));
    }
}

/// All sources use seconds since the application's unscaled wall-clock origin.
pub(in crate::platform::web) fn deadline(rt: &RuntimeCore, child: Option<f64>) -> Option<f64> {
    let motion = rt
        .retained_present_wake_deadline()
        .and_then(|due| Some(due.saturating_duration_since(rt.wall_start?).as_secs_f64()));
    [rt.wake_deadline(), child, motion]
        .into_iter()
        .flatten()
        .min_by(f64::total_cmp)
}
