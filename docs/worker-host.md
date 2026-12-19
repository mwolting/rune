# Rune worker host

Serve `crates/rune/src/platform/web/worker/{host,bootstrap,input,protocol}.mjs` together
with an independently built wasm-bindgen app. Use wasm-bindgen's `web` target. The
document supplies a container with a definite width and height. The host adds a
focusable surface, two stacked canvases and a textarea for keyboard and IME input.

```js
import { launchRuneWorker } from './worker/host.mjs';

const { port1, port2 } = new MessageChannel();
port1.onmessage = ({ data }) => console.log(data);

const session = launchRuneWorker({
    container: document.querySelector('#app'),
    appUrl: new URL('./app.js', import.meta.url),
    wasmUrl: new URL('./app_bg.wasm', import.meta.url),
    preStart: [new URL('./telemetry.mjs', import.meta.url)],
    ports: { telemetry: port2 },
    startupData: { initialRoute: '/inbox' },
    onError: error => console.error(error),
});

await session.ready;
// Later, when unmounting the app:
session.shutdown();
port1.close();
```

A pre-start module runs in the worker and can use
`globalThis.__runeWorker.ports.telemetry.postMessage(data)` at module scope.

## Launch options

| Option | Contract |
| --- | --- |
| `container` | Required document HTMLElement. Keep the element sized while the host is mounted. |
| `appUrl` | Required URL of the app's wasm-bindgen ES module. Relative strings resolve against the document base URL. |
| `wasmUrl` | Optional URL passed to the default initializer as `{ module_or_path: wasmUrl }`. With no override, the host calls the initializer without arguments. |
| `preStart` | Up to 16 ES module URLs. The bootstrap imports them in order after installing the context and before importing the app module. |
| `ports` | Up to 16 distinct MessagePort endpoints keyed by names matching `[A-Za-z][A-Za-z0-9_-]{0,63}`. The worker receives the endpoints. The caller retains responsibility for their peers. After transfer, a fallback needs fresh endpoints. |
| `startupData` | JSON-shaped data, default `null`. It is cloned into the context before imports. It supports up to 16 levels below the root, 1,024 values, and 65,536 UTF-16 code units shared by string values and object keys. |
| `startExport` | Optional name of a wasm-bindgen JS export. The bootstrap invokes it with no arguments after awaiting the default initializer, then awaits its result. Omit it for an app that starts from `#[wasm_bindgen(start)]`. |
| `onGesture(event)` | Synchronous document callback for trusted `pointerdown`, `pointerup` and `keydown` inside the host. Call DOM APIs that require transient user activation directly in this hook on the appropriate gesture. |
| `fallback({ container, error })` | Optional mount function for startup failures before app import. It may return a disposer or a promise for one. The host removes its own DOM and terminates the worker before calling it. |
| `onError(error)` | Receives worker failures and document-side input, gesture and clipboard errors. |
| `startupTimeoutMs` | Time to first CPU paint, default 15,000 ms. Accepts integers from 1 to 120,000. |

`launchRuneWorker(options)` returns `{ ready, shutdown }`. Invalid options throw
synchronously. `ready` resolves to `'worker'` once the app initializer and optional
export have completed and the worker has sent `ready`. It resolves to `'fallback'`
when the fallback finishes mounting. Startup errors reject it if fallback is
unavailable or fails. The worker waits for the document to acknowledge
`startingApp` before importing the app. Once the document receives that signal,
failures go to `onError` without invoking the fallback. A fatal failure after
`ready` resolves is reported through `onError` and tears down the worker host.

`shutdown()` is synchronous and idempotent. It removes the host DOM, listeners
and observers, and calls the fallback disposer if one exists. A fallback disposer
that arrives after shutdown is called on arrival. The worker gets a best-effort
`shutdown` event before termination, with a 100 ms deadline for its acknowledgement.
If `ready` is pending, shutdown rejects it with `AbortError`.

## Worker context and outputs

Before the first pre-start import, the bootstrap assigns `globalThis.__runeWorker`.
The context contains `cpu` and `gpu` (two distinct transferred OffscreenCanvases),
`width` and `height` (integer physical pixels), `scale` (device pixel ratio),
`focused`, `visible`, `dark`, `startupData`, `ports`, `send(type, value)` and
`event`. The app assigns `event = eventObject => …`. The bootstrap updates the
context's size, focus, visibility and dark preference before the corresponding
callback. The app owns canvas backing sizes after transfer and applies resize
events when it needs new surfaces. Each physical dimension is between 1 and
8,192, and the device pixel ratio is between 0.1 and 16.

| `type` | `value` | Effect |
| --- | --- | --- |
| `ready` | `null` | First CPU paint. The CPU canvas is visible at startup. |
| `gpu` | `null` | Show the GPU canvas after a completed GPU frame. |
| `cpu` | `null` | Show the CPU canvas after switching back from GPU. |
| `cursor` | CSS cursor string | Set the host cursor. |
| `textInput` | Boolean | Enable or disable the textarea. The host moves focus to it only while the host already owns focus. |
| `clipboard` | Plain-text string | Request a document clipboard write. Browser permissions and activation still apply. |
| `error` | Error message string | Report a fatal worker failure. |

`send` returns a boolean. Unknown types, values outside protocol bounds and sends
after shutdown return `false`. A touch-driven request for text input can arrive
after the triggering gesture. On platforms that require activation to raise the
virtual keyboard, a subsequent tap can focus the already-enabled textarea during
activation.

## Input event schema

Each event is a flat object with a string `type`. Fields in each row are present.
Modifier flags are the booleans `altKey`, `ctrlKey`, `metaKey` and `shiftKey`.

| `type` | Remaining fields |
| --- | --- |
| `pointerdown`, `pointermove`, `pointerup`, `pointercancel`, `pointerleave` | Numeric `x`, `y`, `pointerId`, `button`, `buttons`, `pressure`, `tangentialPressure`, `tiltX`, `tiltY`, `twist`, `width` and `height`. String `pointerType`, boolean `isPrimary`, and modifier flags. |
| `wheel` | Numeric `x`, `y`, `deltaX`, `deltaY`, integer `deltaMode` and modifier flags. |
| `keydown`, `keyup` | String `key` and `code`. Boolean `repeat`, `isComposing` and `textInput` (the event targets the textarea), and modifier flags. |
| `compositionstart`, `compositionupdate`, `compositionend`, `input`, `paste` | String `text`. |
| `copy`, `cut`, `shutdown` | Type only. |
| `resize` | Integer physical `width`, `height` and numeric `scale`. |
| `focus` | Boolean `focused`. |
| `visibility` | Boolean `visible`. |
| `colorScheme` | Boolean `dark`. |

Pointer and wheel positions are host-local CSS pixels. Pointer contact sizes are
CSS pixels and pressure is normalized by the DOM. Wheel deltas retain DOM units
(`0` pixels, `1` lines, `2` pages). Only the textarea emits plain `input`.
`compositionend` carries the IME commit, with empty text on cancellation. Key
events still arrive for clipboard shortcuts. Native `paste`, `copy` and `cut`
events carry the clipboard action, so the app should suppress a corresponding
shortcut action from its key handler.

Each direction keeps one acknowledged batch of up to 16 events in flight and
queues up to 64 additional events. Each batch or queue carries at most 262,144
UTF-16 code units of text. Adjacent queued moves for the same pointer with the
same buttons, resizes, and updates to the same composition may be replaced by
their latest value. Input text and clipboard strings are limited to 65,536 code
units, cursor strings to 512, and error messages to 2,048. The protocol stops the
host on overflow or malformed packets. App-owned MessagePorts follow the app's
own protocol and flow control.

## Selecting a backend

Copy `launch.mjs` alongside the four modules above. Use `launchRune` for a single
entry point. Use a fresh document canvas for main startup. The existing main-thread
application must mount it (here via `App::canvas_id("rune")`). In worker mode the
transferred surfaces replace the canvas lookup. No Rust feature flag, shared heap,
atomics, cross-origin isolation or bundler is required for the default build.

```js
import { launchRune } from './worker/launch.mjs';

const session = launchRune({
    mode: 'auto', // 'main' and 'worker' force that path
    container: document.querySelector('#app'),
    appUrl: './app.js',
    preStart: ['./extensions.js'],
    startExport: 'start', // only for an explicitly started application
    async main({container}) {
        const canvas = document.createElement('canvas');
        canvas.id = 'rune';
        container.append(canvas);
        await import('./extensions.js');
        const app = await import('./app.js');
        await app.default();
        await app.start();
    },
    onGesture() {
        if (audioContext.state === 'suspended') audioContext.resume().catch(console.error);
    },
});
console.log(await session.ready);
```

Here `audioContext` is a document-owned AudioContext. The gesture hook applies to
the entire worker surface. Gate it synchronously in the host if necessary. Waiting
for worker hit testing can lose activation. Main mode uses the application's own
normal gesture listeners. The host captures wheel, primary pointer focus and context
menu defaults. It cancels navigation keys on the surface and leaves ordinary typing
to the textarea. A worker cannot retroactively prevent a browser default action.

In auto mode the wrapper supplies `main` as the pre-import fallback. Explicit main
mode resolves to `main` after that entry returns. Provide a disposer for JS resources
when possible. A full-page main Rune app may need a reload to start again. Give
the worker a new MessageChannel per launch. To connect two workers directly, pass
one endpoint to each worker. The document may retain a separate port for platform
operations with application-defined request IDs, bounds and error replies.

## Scope of the worker path

The existing document backend uses Rune's window event loop, DOM canvas lookup,
synchronous input callbacks and page integrations. The worker branches before
canvas lookup, starts the same pending application and owns its thread-local
runtime, frame clock and renderers. Only the worker acquires contexts. CPU strips
stay there. A hidden GPU submission must validate and complete before switching.
Device loss falls back to CPU where the scene permits. Use the default build with
`cpu-boot` for software rendering. `CpuFirst::Only` forces CPU. Other startup
preferences use the worker's CPU-first policy. There is no GPU recovery retry.

This is a single fixed-size host region that follows container size and DPR.
Use the document backend for islands, nested windows, overlays, static documents,
DOM accessibility mirrors, browser navigation, native surfaces, drag/drop, file
dialogs, rich clipboard, menus and other DOM platform commands. The textarea has
no full selection or caret geometry mirror. Native paste and plain text writes
are supported, and programmatic clipboard reads return empty. The worker takes
the full frame path, without the document shell's retained pose optimizations,
frame reports, background timer parity or per-window pacing policies. Hidden
tabs may suspend worker rAF, including before readiness. Absolute URLs are safest
for fonts and assets because relative fetches resolve against the worker script.
Application JS imports must be safe to evaluate without Window or Document.

## Browser verification

Run the same application in worker and main modes on Chromium, Firefox and Safari.
Use HTTPS or localhost. WebGPU availability depends on the worker, adapter and driver.

- Check first paint with `RUNE_CPU_FIRST = 'only'` on the worker global, then with
  the default policy. When WebGPU is available, check that the visible canvas
  switches without a blank frame.
- Resize, zoom and move between displays. Check pointer alignment, scrolling
  and drag capture across the host boundary.
- Focus an editor, commit and cancel IME composition, and test copy, cut and
  paste. Switch tabs during input and check that focus and animation recover.
- Pause animation and verify that frame requests stop after pending work settles.
- In auto mode, fail a pre-start import and verify a single main launch. Fail
  the app export separately and verify that the host reports the error without
  restarting the app. Shut down and mount again with fresh ports.
