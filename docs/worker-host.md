# Run a Rune app in a dedicated web worker

For a single full-page application with an automatic wasm-bindgen start, use
the normal [web build](../WEB.md) with one extra flag.

```sh
scripts/web-build.sh web-hello --worker --out target/web
```

Serve the output directory over HTTPS or localhost. The generated page calls
`launch()` with the default `auto` backend. No custom HTML, JavaScript, atomics,
shared memory or cross-origin isolation is required. Existing builds without
`--worker` keep their document entry point. The launcher also supports `--split` and existing
`--dual-gpu` builds. In split builds the selected realm binds the main exports
before invoking the explicit start function.

## Bring your own page

Use `--worker --no-html` and import the generated `rune.js`. It locates the
versioned application, WASM and worker modules relative to itself. Deploy the
entire build directory and revalidate `rune.js` on deployment.

```js
import { launch } from './rune.js';

const session = launch({ backend: 'worker' });
await session.ready;
```

For an explicit Rust start export with application integrations, supply only
the options you need. Here the document owns an AudioContext and an engine
worker. After transfer, the two workers communicate directly.

```js
const { port1, port2 } = new MessageChannel();
engine.postMessage({ ui: port1 }, [port1]);

const session = launch({
    backend: 'worker',
    imports: ['./extensions.js'],
    start: 'start',
    ports: { engine: port2 },
    startupData: { initialRoute: '/inbox' },
    onGesture() {
        if (audioContext.state === 'suspended') audioContext.resume().catch(console.error);
    },
    onError: error => console.error(error),
});
await session.ready;
// Later, when unmounting the worker:
session.shutdown();
```

The extension module can use `globalThis.__runeWorker.ports.engine` and
`globalThis.__runeWorker.startupData` immediately. Application modules must be
safe to evaluate without Window or Document. Use `globalThis` for realm-local
state. Use absolute URLs for fetches when the script and page live in different
directories.

## Launch options

| Option | Contract |
| --- | --- |
| `backend` | `auto` prefers a worker and falls back before app import. `worker` requires a worker. `main` starts directly on the document. |
| `container` | Defaults to a full viewport on `document.body`. Give a custom element a definite width and height. The host adds two stacked canvases and a textarea. |
| `imports` | Up to 16 ES module URLs, resolved against the document base and imported in order before the app. |
| `ports` | Up to 16 distinct MessagePort endpoints keyed by names matching `[A-Za-z][A-Za-z0-9_-]{0,63}`. The worker receives the endpoints. The caller retains responsibility for their peers. After transfer, a fallback needs fresh endpoints. |
| `startupData` | JSON-shaped data, default `null`. It is cloned into the context before imports. It supports up to 16 levels below the root, 1,024 values, and 65,536 UTF-16 code units shared by string values and object keys. |
| `start` | Optional name of a wasm-bindgen JS export. The bootstrap invokes it with no arguments after awaiting the default initializer, then awaits its result. Omit it for an app that starts from `#[wasm_bindgen(start)]`. |
| `onGesture(event)` | Synchronous document callback for trusted `pointerdown`, `pointerup` and `keydown` inside the host. Call DOM APIs that require transient user activation directly in this hook on the appropriate gesture. |
| `main({ container, error })` | Optional replacement for document startup. Used in main mode and on fallback. May return a disposer or a promise for one. Only fallback supplies an error. |
| `onError(error)` | Receives worker failures and document-side input, gesture and clipboard errors. |
| `startupTimeoutMs` | Worker startup deadline, default 15,000 ms. Accepts integers from 1 to 120,000. |

`launch(options)` returns `{ ready, shutdown }`. Invalid options throw
synchronously. Direct document startup resolves to `'main'` after initialization.
Worker startup resolves to `'worker'` once the app initializer and optional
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
`event`. Rune installs the event callback. The bootstrap updates the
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
| `mirror`, `caret` | Bounded edit context or caret rectangle | Keep the browser selection and IME candidate position in sync. Secure field values stay in Rune. |
| `accessibility` | Chunk of a keyed patch | Update changed nodes in the document accessibility tree. |
| `richClipboard` | Read, write or cancellation request | Transfer text, HTML or PNG data through the browser clipboard. |
| `files` | Picker, drag feedback, write or release request | Use browser file handles and downloads. |
| `browser` | Platform command | Control navigation, page title, leave confirmation, screen wake lock, keyboard lock and fullscreen. |
| `gpuFallback` | Stage and reason | Dispatch the browser GPU fallback event. |
| `error` | Error message string | Report a fatal worker failure. |

`send` returns a boolean. Unknown types, values outside protocol bounds and sends
after shutdown return `false`. A touch-driven request for text input can arrive
after the triggering gesture. On platforms that require activation to raise the
virtual keyboard, a subsequent tap can focus the already-enabled textarea during
activation.

## Input event schema

Each event has a string `type`. Fields in each row are present.
Modifier flags are the booleans `altKey`, `ctrlKey`, `metaKey` and `shiftKey`.

| `type` | Remaining fields |
| --- | --- |
| `pointerdown`, `pointermove`, `pointerup`, `pointercancel`, `pointerleave` | Numeric `x`, `y`, `pointerId`, `button`, `buttons`, `pressure`, `tangentialPressure`, `tiltX`, `tiltY`, `twist`, `width` and `height`. String `pointerType`, boolean `isPrimary`, and modifier flags. |
| `wheel` | Numeric `x`, `y`, `deltaX`, `deltaY`, integer `deltaMode` and modifier flags. |
| `keydown`, `keyup` | String `key` and `code`. Boolean `repeat`, `isComposing` and `textInput` (the event targets the textarea), and modifier flags. |
| `compositionstart`, `compositionupdate`, `compositionend`, `input` | String `text`. |
| `selection` | Mirror revision and UTF-16 anchor and focus offsets. |
| `richClipboard`, `files`, `accessibility`, `browser` | A `value` containing a typed event, action or reply for the corresponding service. |
| `shutdown` | Type only. |
| `resize` | Integer physical `width`, `height` and numeric `scale`. |
| `focus` | Boolean `focused`. |
| `visibility` | Boolean `visible`. |
| `colorScheme` | Boolean `dark`. |

Pointer and wheel positions are host-local CSS pixels. Pointer contact sizes are
CSS pixels and pressure is normalized by the DOM. Wheel deltas retain DOM units
(`0` pixels, `1` lines, `2` pages). Only the textarea emits plain `input`.
`compositionend` carries the IME commit, with empty text on cancellation. Key
events still arrive for clipboard shortcuts. Native `paste`, `copy` and `cut`
events supply the clipboard action. Rune suppresses duplicate edit commands.

Each direction keeps one acknowledged batch of up to 16 events in flight and
queues up to 64 additional events. The input text budget per batch or queue is 262,144
UTF-16 code units. Service payloads have separate limits. Adjacent queued moves for the same pointer with the
same buttons, resizes, and updates to the same composition may be replaced by
their latest value. Input text is limited to 65,536 code units per event,
cursor strings to 512, and error messages to 2,048. Clipboard text and HTML
are each capped at 16 million UTF-16 units and PNGs at 32 MiB. The protocol stops the
host on overflow or malformed packets. App-owned MessagePorts follow the app's
own protocol and flow control.

## Document startup and activation

By default, main mode and automatic fallback load the same imports, initialize
the same WASM module and invoke the same optional export. The app uses its
normal document mount. For `App::canvas_id`, supply that canvas in the page or
create it in a custom `main` callback. The worker host removes its own elements
before fallback. Worker ports and startup data belong to the worker. Use
`main` for integrations that need fresh ports or document-specific setup.
A full-page document app may require a reload to start again.

The gesture hook applies to the whole worker surface. Gate it synchronously
in the document if necessary. Waiting for worker hit testing can lose activation.
Main mode uses the app's normal gesture listeners. The worker host captures
wheel, primary pointer focus and context menu defaults. It cancels navigation
keys on the surface and leaves ordinary typing to the textarea. A worker cannot
retroactively prevent a browser default action.

## Application surfaces

For a shared-state island, put a canvas with the requested ID in the page
and call `app.web_island("pane", view)` as usual. The host resolves the ID and
temporarily replaces that canvas with the two rendering surfaces. It restores
the original node on unmount. Each island has its own input port and frame
clock. All views share the same WASM instance. Up to 32 islands can be mounted
alongside the primary app. ID resolution is asynchronous. Check the returned
island handle for mount errors.

The worker updates the accessibility mirror with keyed patches, one acknowledged
32 KiB chunk at a time. A patch larger than 4 MiB clears the mirror. Rune retries
a snapshot when the runtime changes again. The text proxy uses the same bounded
editing context as the document backend. Selection messages carry a revision so
a stale selection cannot change a different field.

Native paste carries text, HTML, images and file references. Browser clipboard
permissions still apply. The host starts a clipboard write during a copy or cut
gesture when the browser supports deferred clipboard data. File pickers use
the current activation or ask for a fresh click if it expired. OS file and text
drops deliver browser handles or text. The application cannot cancel a browser
event retroactively. A successful navigation request in the worker means the
document accepted the message. Browser policies can still prevent the action.

## Frame lifecycle

Only the worker acquires rendering contexts. CPU strips stay in the worker.
A hidden WebGPU submission must validate and complete before switching.
Use the default build with `cpu-boot` for software rendering. `CpuFirst::Only`
forces CPU. Other preferences use CPU-first startup. Device loss falls back
to CPU where the scene permits. The worker does not retry GPU initialization.
`on_frame_encoded` measures application frame production. Browser presentation
can occur later.

Hidden tabs use timed wakes for pending application deadlines and stop ticking
presentation animations. Browsers can throttle these timers or suspend the
worker. Restoring visibility schedules a fresh frame.

Use the document backend for static document layouts, direct DOM canvas handles,
in-canvas windows and overlays, native view embedding and page menus. The worker
renders whole frames and does not implement retained pose shortcuts or per-window
pacing policies. Automatic selection checks browser capabilities only.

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

- Tab through mirrored controls and activate a button from the accessibility tree.
  Check caret position, backward selection and IME placement after scrolling.
- Paste formatted text and an image, drop files and text, open and save a file,
  and cancel a picker after activation expires. Repeat with clipboard access denied.
- Mount an island by ID, edit shared state in each view, then unmount and remount it.
  Check that shutdown restores the original canvas.
- Observe a scheduled application timer while hidden, then reveal the tab. Check
  that an idle tab schedules no more draws. Exercise back/forward navigation,
  fullscreen changes and reduced-motion preferences.
