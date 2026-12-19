# Worker isolation lab

Use the WASM target and matching wasm-bindgen CLI described in [WEB.md](../../../WEB.md).
From the repository root, run these commands manually.

```sh
bash examples/web-hello/worker/build.sh
python3 -m http.server 8080 --directory target/worker-demo
```

Open localhost:8080 with `?mode=worker`, then repeat with `?mode=main`.
Both launch the same chat WASM. This debug build is for checking isolation.
Use optimized builds and alternating runs before comparing performance.

## What to check

1. Confirm chat content appears. In the worker inspector verify that the CPU canvas has a 2D
   context and that the second canvas becomes opaque after the first validated WebGPU frame.
   Disable WebGPU or set `globalThis.RUNE_CPU_FIRST = 'only'` in the worker pre-start module
   to exercise the CPU path. Check for blank frames or text changing at handover.
2. Resize, zoom, and move between displays. Check text sharpness and hit positions at each DPR.
   Drag the scrollbar outside the canvas and release. Scroll with wheel and trackpad.
3. Focus the editor, type, select, copy, cut, paste and submit. Compose Japanese or Chinese
   text, commit once and cancel another composition. Switch tabs mid-drag and while composing.
   Check focus recovery and absence of stuck buttons, duplicate text or duplicate submissions.
4. With the editor blurred and animation paused, frame count should settle. Animate, hide the
   tab and return. Check that the view resumes and that pausing returns to idle.
5. Press **Stall Rune**. In main mode the heartbeat should pause for roughly 250 ms.
   In worker mode the heartbeat should continue, subject to OS and browser scheduling.
6. Start **Animate**, wait for stable frames, then press **Stall page**. Compare the count
   of draws timestamped inside the pause. It should be positive in worker mode and zero
   in main mode. The bar uses Rune poll deadlines. The green heartbeat uses a page timer.
7. Test `?mode=auto&fail=1` for pre-start failure and fresh main canvas fallback. Forced
   worker mode should report failure. Use Recreate for shutdown and same-page worker recreation (main mode reloads).

First frame includes fetching and compiling the module. Frame gaps include idle time.
Input timing samples the interval from a document input marker to a subsequent application
draw via a separate port. It cannot prove the particular event was consumed by that draw.
The frame hook runs after application rendering. It cannot measure compositor presentation.
The lab polls metrics four times per second, with one outstanding sample and a bounded
180-frame history. The library sends no such periodic messages.

## Device-free checks

```sh
web=crates/rune/src/platform/web/worker
node --test "$web"/*.test.mjs
tmp=$(mktemp -d)
npm install --prefix "$tmp" @anomaly/tear@0.4.0 @napi-rs/canvas@1.2.1
cp "$web"/{scheduler.js,protocol.mjs,*.tear.ts} "$tmp/"
(cd "$tmp" && node_modules/.bin/tear test scheduler.tear.ts mailbox.tear.ts --runs 200)
bash examples/web-hello/worker/build.sh "$tmp/demo"
node "$tmp/demo/smoke.mjs"
```

Tear needs Bun. It drives the real scheduler and mailbox with a controlled clock and
transport. The smoke check runs the generated Rust application against a Node software
canvas. These checks do not cover actual browser event dispatch, IME or GPU drivers.

## Browser coverage

Check current Chromium, Firefox and Safari separately. MDN records
[canvas transfer](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/transferControlToOffscreen)
from Chrome 69, Firefox 105 and Safari 16.4, and
[dedicated worker rAF](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame)
from 69, 99 and 16.4 respectively. Use a document-created worker. A missing or unsupported
worker rAF falls back to one timer per requested frame.
[Worker WebGPU](https://developer.mozilla.org/en-US/docs/Web/API/WorkerNavigator/gpu)
requires a secure context. Safari added it in 26. Firefox and Chromium availability
depends on OS, adapter and driver. Treat adapter acquisition and successful rendering
as the capability check. These are compatibility references, not browser test results.
