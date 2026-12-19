// One scheduler per dedicated worker. Wakes may arrive from inside a frame.
export function active() {
    return typeof document === "undefined" && !!globalThis.__runeWorker;
}
export function host() { return globalThis.__runeWorker; }
export function send(type, value) { host().send(type, value); }

export function scheduler(clock, draw) {
    let pending;
    function cancel() {
        pending?.cancel();
        pending = undefined;
    }
    function wake() {
        if (pending?.kind === "frame") return;
        cancel();
        const run = () => {
            pending = undefined;
            draw();
        };
        if (typeof clock.requestAnimationFrame === "function") {
            try {
                const id = clock.requestAnimationFrame(run);
                pending = {kind: "frame", cancel: () => clock.cancelAnimationFrame(id)};
                return;
            } catch (error) {
                if (error.name !== "NotSupportedError") throw error;
            }
        }
        const id = clock.setTimeout(run, 16);
        pending = {kind: "frame", cancel: () => clock.clearTimeout(id)};
    }
    function sleepUntil(ms) {
        if (pending?.kind === "frame") return;
        cancel();
        if (Number.isFinite(ms)) {
            const id = clock.setTimeout(wake, Math.min(2147483647, Math.max(0, ms)));
            pending = {kind: "timer", cancel: () => clock.clearTimeout(id)};
        }
    }
    return {wake, sleepUntil};
}

const loop = scheduler(globalThis, () => host().frame());
export function wake() {
    if (host().frame) loop.wake();
}
export const sleepUntil = loop.sleepUntil;
