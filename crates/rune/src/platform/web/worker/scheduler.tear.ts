import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { scheduler } from "./scheduler.js";

type Action = { op: "wake" | "idle" | "deadline" | "tick" | "animate" };
type State = { pending: "frame" | "timer" | "idle", frames: number };

function open() {
    const queue = new Map<() => void, string>();
    const enqueue = (kind: string) => (fn: () => void) => {
        queue.set(fn, kind);
        return fn;
    };
    let frames = 0;
    let animate = false;
    const loop = scheduler({
        requestAnimationFrame: enqueue("frame"),
        setTimeout: enqueue("timer"),
        cancelAnimationFrame: fn => queue.delete(fn),
        clearTimeout: fn => queue.delete(fn),
    }, () => {
        frames++;
        if (animate) loop.wake();
    });
    return {
        snapshot: () => ({ frames, pending: [...queue.values()].join(",") || "idle" }),
        step({op}: Action) {
            animate = op === "animate";
            if (op === "wake") loop.wake();
            else if (op === "deadline") loop.sleepUntil(50);
            else if (op === "idle") loop.sleepUntil(Infinity);
            else for (const fn of queue.keys()) {
                queue.delete(fn);
                fn();
                break;
            }
        },
    };
}

type App = ReturnType<typeof open>;
type Snap = ReturnType<App["snapshot"]>;
const clock = host<App, Action, Snap, Snap>({
    open,
    act(app, action) { app.step(action); return app.snapshot(); },
    observe: app => app.snapshot(),
});

export default test<Action, State>({
    id: "worker-scheduling",
    description: "A frame preempts a timer and self-wakes survive callback completion",
    maxSteps: 40,
    hosts: {clock},
    state: () => ({ pending: "idle", frames: 0 }),
    choices: () => ["wake", "deadline", "idle", "tick", "animate"].map(op => choice({op} as Action)),
    act(w, action) {
        w.hosts.clock.send(action);
        const state = w.state;
        switch (action.op) {
            case "wake": state.pending = "frame"; break;
            case "deadline": if (state.pending !== "frame") state.pending = "timer"; break;
            case "idle": if (state.pending !== "frame") state.pending = "idle"; break;
            default:
                if (state.pending === "timer") state.pending = "frame";
                else if (state.pending === "frame") {
                    state.frames++;
                    if (action.op !== "animate") state.pending = "idle";
                }
        }
    },
    check(w) {
        expect(w.apps.clock.snapshot().pending, "queued callbacks").toEqual(w.state.pending);
        expect(w.apps.clock.snapshot().frames, "produced frames").toEqual(w.state.frames);
    },
});
