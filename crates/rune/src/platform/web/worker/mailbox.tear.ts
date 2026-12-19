import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { mailbox, validInput, coalesceInput } from "./protocol.mjs";

type Action = { op: "send" | "deliver" | "ack" | "toggle" | "stop" };
type State = { sent: number, stopped: boolean };

function open() {
    const wire: unknown[] = [];
    const replies: unknown[] = [];
    const received: number[] = [];
    let accepting = false;
    let next = 0;
    const common = {
        incoming: validInput, outgoing: validInput, coalesce: coalesceInput,
        fail(error: Error) { throw error; },
    };
    const sender = mailbox({ ...common, post: m => wire.push(m), receive() {} });
    const receiver = mailbox({
        ...common, post: m => replies.push(m), canReceive: () => accepting,
        receive: event => received.push(Number(event.text)),
    });
    function step({op}: Action) {
        switch (op) {
            case "send": sender.send({type: "input", text: String(++next)}); break;
            case "deliver": if (wire.length) receiver.handle(wire.shift()); break;
            case "ack": if (replies.length) sender.handle(replies.shift()); break;
            case "toggle": accepting = !accepting; receiver.resume(); break;
            case "stop": sender.stop(); receiver.stop(); break;
        }
    }
    const snapshot = () => ({ received: [...received], transit: wire.length + replies.length });
    return {step, snapshot};
}

type App = ReturnType<typeof open>;
type Snap = ReturnType<App["snapshot"]>;
const link = host<App, Action, Snap, Snap>({
    open,
    act(app, action) { app.step(action); return app.snapshot(); },
    observe: app => app.snapshot(),
});

export default test<Action, State>({
    id: "worker-mailbox",
    description: "Delayed consumer and acknowledgements preserve FIFO and bounded transit",
    maxSteps: 60,
    hosts: {link},
    state: () => ({ sent: 0, stopped: false }),
    choices: () => ["send", "send", "deliver", "ack", "toggle", "stop"].map(op => choice({op} as Action)),
    act(w, action) {
        w.hosts.link.send(action);
        if (action.op === "stop") w.state.stopped = true;
        if (!w.state.stopped && action.op === "send") w.state.sent++;
    },
    check(w) {
        const {received, transit} = w.apps.link.snapshot();
        expect(transit <= 1, "one batch or acknowledgement").toEqual(true);
        expect(received.length <= w.state.sent, "no extra deliveries").toEqual(true);
        expect(received, "ordered prefix").toEqual(Array.from({length: received.length}, (_, i) => i + 1));
    },
});
