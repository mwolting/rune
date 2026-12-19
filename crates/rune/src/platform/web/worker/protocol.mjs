import * as accessibility from './accessibility.mjs';
import * as browser from './browser.mjs';
import * as files from './files.mjs';
import * as richClipboard from './clipboard.mjs';

export const services = {accessibility, browser, files, richClipboard};

export const VERSION = 1;
export const MAX_TEXT = 65_536;
export const MAX_URL = 8_192;
export const MAX_IMPORTS = 16;
export const MAX_PORTS = 16;

const MAX_PENDING = 64;
const MAX_BATCH = 16;
const MAX_PENDING_TEXT = 4 * MAX_TEXT;

const bool = value => typeof value === 'boolean';
const number = (min, max) => value => Number.isFinite(value) && value >= min && value <= max;
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const string = max => value => typeof value === 'string' && value.length <= max;
const sequence = integer(1, Number.MAX_SAFE_INTEGER);
const coordinate = number(-10_000_000, 10_000_000);
const modifiers = { altKey: bool, ctrlKey: bool, metaKey: bool, shiftKey: bool };
const pointer = {
    x: coordinate, y: coordinate,
    pointerId: integer(-1, 0x7fff_ffff), pointerType: string(32), isPrimary: bool,
    button: integer(-1, 31), buttons: integer(0, 0xffff),
    pressure: number(0, 1), tangentialPressure: number(-1, 1),
    tiltX: number(-90, 90), tiltY: number(-90, 90), twist: integer(0, 359),
    width: number(0, 10_000_000), height: number(0, 10_000_000),
    ...modifiers,
};
const key = {
    key: string(256), code: string(256), repeat: bool, isComposing: bool, textInput: bool,
    ...modifiers,
};
const text = { text: string(MAX_TEXT) };
const selection = {revision: integer(0, 0xffff_ffff), anchor: integer(0, MAX_TEXT), focus: integer(0, MAX_TEXT)};
// The CPU renderer is the first surface and caps each dimension at 8192.
const size = { width: integer(1, 8_192), height: integer(1, 8_192), scale: number(0.1, 16) };
const inputs = {
    pointerdown: pointer, pointermove: pointer, pointerup: pointer, pointercancel: pointer, pointerleave: pointer,
    wheel: { x: coordinate, y: coordinate, deltaX: coordinate, deltaY: coordinate, deltaMode: integer(0, 2), ...modifiers },
    keydown: key, keyup: key, selection,
    compositionstart: text, compositionupdate: text, compositionend: text, input: text,
    ...Object.fromEntries(Object.entries(services).map(([name, service]) => [name, {value: service.validResponse}])),
    resize: size, focus: { focused: bool }, visibility: { visible: bool }, colorScheme: { dark: bool },
};
const outputs = {
    ready: value => value === null,
    gpu: value => value === null,
    gpuFallback: value => fields(value, {
        stage: stage => ['init', 'device_lost', 'shader', 'handover_timeout'].includes(stage),
        reason: string(2048),
    }),
    cpu: value => value === null,
    cursor: string(512),
    textInput: bool,
    caret: value => fields(value, {x: coordinate, y: coordinate, w: coordinate, h: coordinate}),
    mirror: value => fields(value, {...selection, ...text, mode: string(32), autocomplete: string(128),
        secure: bool, reset: bool}) && (!value.secure || value.text === ''),
    ...Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.validRequest])),
    error: string(2_048),
};

export function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value, schema, envelopeFields = 0) {
    return object(value) && Object.keys(value).length === Object.keys(schema).length + envelopeFields
        && Object.entries(schema).every(([name, check]) => Object.hasOwn(value, name) && check(value[name]));
}

export function validSize(value) {
    return fields(value, size);
}

export function validInput(event) {
    return object(event) && Object.hasOwn(event, 'type') && typeof event.type === 'string'
        && Object.hasOwn(inputs, event.type) && fields(event, inputs[event.type], 1);
}

export function validOutput(message) {
    return object(message) && Object.keys(message).length === 2
        && Object.hasOwn(message, 'type') && typeof message.type === 'string'
        && Object.hasOwn(message, 'value') && Object.hasOwn(outputs, message.type)
        && outputs[message.type](message.value);
}

export function validUrl(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_URL;
}

export function validPortName(name) {
    return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name);
}

export function validStartExport(value) {
    return value === null || (typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(value));
}

export function validStartupData(value) {
    let remainingNodes = 1_024;
    let remainingText = MAX_TEXT;
    function checkText(text) {
        remainingText -= text.length;
        return remainingText >= 0;
    }
    function visit(node, depth) {
        if (--remainingNodes < 0 || depth > 16) return false;
        if (node === null || typeof node === 'boolean' || Number.isFinite(node)) return true;
        if (typeof node === 'string') return checkText(node);
        if (Array.isArray(node)) {
            if (node.length > remainingNodes) return false;
            for (let i = 0; i < node.length; i++) {
                if (!Object.hasOwn(node, i) || !visit(node[i], depth + 1)) return false;
            }
            return true;
        }
        if (!object(node)) return false;
        const prototype = Object.getPrototypeOf(node);
        if (prototype !== Object.prototype && prototype !== null) return false;
        for (const key of Object.keys(node)) {
            if (!checkText(key) || !visit(node[key], depth + 1)) return false;
        }
        return true;
    }
    return visit(value, 0);
}

export function control(message, kind) {
    return object(message) && Object.keys(message).length === 1 && message.kind === kind;
}

export function errorMessage(error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.slice(0, 2_048);
}

function textLength(item) {
    return item.text?.length ?? (typeof item.value === 'string' ? item.value.length : 0);
}

export function coalesceInput(previous, next) {
    if (previous?.type !== next.type) return false;
    if (next.type === 'pointermove') return previous.pointerId === next.pointerId
        && previous.buttons === next.buttons && previous.button === next.button;
    if (next.type === 'files') return previous.value.kind === next.value.kind
        && next.value.kind.endsWith('_drag_over') && previous.value.drag === next.value.drag;
    return next.type === 'resize' || next.type === 'compositionupdate';
}

export function coalesceOutput(previous, next) {
    return previous?.type === next.type && (next.type === 'cursor' || next.type === 'textInput' || next.type === 'caret');
}

// Each direction has one acknowledged batch in flight. A receiver can hold that
// batch until its consumer is installed, keeping the platform queue bounded.
export function mailbox({ post, incoming, outgoing, receive, canReceive = () => true, coalesce, fail }) {
    let queue = [];
    let queuedText = 0;
    let sent = 0;
    let inFlight = 0;
    let expected = 1;
    let batch;
    let stopped = false;

    function stop() {
        stopped = true;
        queue = [];
        queuedText = 0;
        batch = undefined;
    }

    function reject(error) {
        stop();
        fail(error);
    }

    function flush() {
        if (stopped || inFlight || queue.length === 0) return;
        const items = queue.splice(0, MAX_BATCH);
        queuedText -= items.reduce((total, item) => total + textLength(item), 0);
        inFlight = ++sent;
        try {
            post({ kind: 'batch', seq: inFlight, items });
        } catch (error) {
            reject(error);
        }
    }

    function send(item) {
        if (stopped || !outgoing(item)) return false;
        if (coalesce(queue.at(-1), item)) queuedText -= textLength(queue.pop());
        queuedText += textLength(item);
        if (queue.length >= MAX_PENDING || queuedText > MAX_PENDING_TEXT) {
            reject(new Error('Rune worker message queue overflow'));
            return false;
        }
        queue.push(item);
        flush();
        return !stopped;
    }

    function resume() {
        if (stopped || !batch) return;
        try {
            while (!stopped && batch.index < batch.items.length && canReceive()) {
                receive(batch.items[batch.index++]);
            }
            if (!stopped && batch.index === batch.items.length) {
                batch = undefined;
                post({ kind: 'ack', seq: expected++ });
            }
        } catch (error) {
            reject(error);
        }
    }

    function handle(message) {
        if (stopped) return;
        if (fields(message, { seq: sequence }, 1) && message.kind === 'ack' && message.seq === inFlight) {
            inFlight = 0;
            flush();
            return;
        }
        if (object(message) && Object.keys(message).length === 3 && message.kind === 'batch'
            && sequence(message.seq) && message.seq === expected && !batch && Array.isArray(message.items)
            && message.items.length > 0 && message.items.length <= MAX_BATCH) {
            let length = 0;
            let valid = true;
            for (const item of message.items) {
                if (!incoming(item)) {
                    valid = false;
                    break;
                }
                length += textLength(item);
                if (length > MAX_PENDING_TEXT) break;
            }
            if (valid && length <= MAX_PENDING_TEXT) {
                batch = { items: message.items, index: 0 };
                resume();
                return;
            }
        }
        reject(new Error('Invalid Rune worker protocol message'));
    }

    return { send, handle, resume, stop };
}
