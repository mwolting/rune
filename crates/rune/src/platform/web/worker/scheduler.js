// One scheduler per surface. Wakes may arrive from inside a frame.
export function active() {
    return typeof document === "undefined" && !!globalThis.__runeWorker;
}
const surfaces = new Set();
let current;
export function host() { return current ?? globalThis.__runeWorker; }
export function mountIsland(id) { return globalThis.__runeWorker.mountIsland(id); }
export function detach() { host().detach?.(); }
export function send(type, value) { return host().send(type, value); }
export function sendTo(surface, type, value) { return surface.send(type, value); }

export function scheduler(clock, draw, visible = () => true) {
    let pending;
    function cancel() {
        pending?.cancel();
        pending = undefined;
    }
    function wake() {
        // A queued rAF can stop indefinitely when the document becomes hidden.
        const kind = visible() ? "frame" : "covered";
        if (pending?.kind === kind) return;
        cancel();
        const run = () => {
            pending = undefined;
            draw();
        };
        if (kind === "frame" && typeof clock.requestAnimationFrame === "function") {
            try {
                const id = clock.requestAnimationFrame(run);
                pending = {kind: "frame", cancel: () => clock.cancelAnimationFrame(id)};
                return;
            } catch (error) {
                if (error.name !== "NotSupportedError") throw error;
            }
        }
        const id = clock.setTimeout(run, kind === "covered" ? 0 : 16);
        pending = {kind, cancel: () => clock.clearTimeout(id)};
    }
    function sleepUntil(ms) {
        if (pending && pending.kind !== "timer") return;
        cancel();
        if (Number.isFinite(ms)) {
            const id = clock.setTimeout(wake, Math.min(2147483647, Math.max(0, ms)));
            pending = {kind: "timer", cancel: () => clock.clearTimeout(id)};
        }
    }
    return {wake, sleepUntil, cancel};
}

// Rust callbacks are synchronous. Bind output to their surface, even if a
// callback schedules a different island while draining shared state updates.
export function bind(surface, group, draw, event) {
    function scoped(callback) {
        return value => {
            const previous = current;
            current = surface;
            try { callback(value); } finally { current = previous; }
        };
    }
    surface.frame = scoped(draw);
    const loop = scheduler(globalThis, surface.frame, () => surface.visible);
    surface.group = group;
    surface.loop = loop;
    surface.event = scoped(event);
    surfaces.add(surface);
    surface.dispose = () => {
        loop.cancel();
        surfaces.delete(surface);
        surface.event = surface.frame = surface.loop = undefined;
    };
    loop.wake();
}

export function wakeGroup(group) {
    for (const surface of surfaces) {
        if (surface.group === group) surface.loop.wake();
    }
}
export function wakeAll() {
    for (const surface of surfaces) surface.loop.wake();
}
export function wake() {
    // Completions outside a frame (e.g. GPU device setup) may concern any surface.
    if (current) current.loop.wake();
    else wakeAll();
}
export function sleepUntil(ms) { host().loop.sleepUntil(ms); }
