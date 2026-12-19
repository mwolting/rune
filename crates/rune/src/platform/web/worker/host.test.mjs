import assert from 'node:assert/strict';
import test from 'node:test';
import { installWorker } from './bootstrap.mjs';
import { launchRuneWorker } from './host.mjs';

class Target {
    listeners = new Map();

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }

    emit(type, options = {}) {
        const event = {
            type, target: this, timeStamp: 10, isTrusted: true, defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
            ...options,
        };
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
        return event;
    }

    listenerCount() {
        return [...this.listeners.values()].reduce((total, listeners) => total + listeners.size, 0);
    }
}

class HTMLElement extends Target {
    children = [];
    style = {};
    hidden = false;
    rect = { width: 201, height: 100, left: 10, top: 20 };

    constructor(document, tag) {
        super();
        this.ownerDocument = document;
        this.tagName = tag;
    }

    append(...children) {
        for (const child of children) child.parent = this;
        this.children.push(...children);
    }

    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(child => child !== this);
        this.parent = undefined;
    }

    contains(element) {
        return element === this || this.children.some(child => child.contains(element));
    }

    focus() {
        const previous = this.ownerDocument.activeElement;
        if (previous === this) return;
        this.ownerDocument.activeElement = this;
        previous?.emit('blur', { relatedTarget: this });
        previous?.parent?.emit('focusout', { target: previous, relatedTarget: this });
        const root = this.tagName === 'textarea' ? this.parent : this;
        root?.emit('focusin', { target: this, relatedTarget: previous });
    }

    setAttribute() {}
    setPointerCapture(id) { this.capture = id; }
    getBoundingClientRect() { return this.rect; }
}

class OffscreenCanvas {
    constructor(width, height) {
        this.width = width;
        this.height = height;
    }
}

class Canvas extends HTMLElement {
    transferControlToOffscreen() {
        this.transferred = new OffscreenCanvas(this.width, this.height);
        return this.transferred;
    }
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function flush() {
    for (let i = 0; i < 32; i++) await Promise.resolve();
}

function harness({ load, supportsWorker = true, connect = true } = {}) {
    const scope = new Target();
    const document = new Target();
    const window = new Target();
    const sizes = [];
    const timers = new Map();
    const queries = new Map();
    const writes = [];
    const workers = [];
    let timerId = 0;
    Object.assign(document, {
        baseURI: 'https://example.test/app/index.html', defaultView: window, visibilityState: 'visible',
        createElement(tag) { return tag === 'canvas' ? new Canvas(this, tag) : new HTMLElement(this, tag); },
        hasFocus: () => true,
    });
    Object.assign(scope, {
        OffscreenCanvas, MessagePort,
        postMessage(data) {
            queueMicrotask(() => { if (!workers[0].terminated) workers[0].emit('message', { data }); });
        },
    });
    Object.assign(window, {
        URL, HTMLElement, HTMLCanvasElement: Canvas, MessagePort, devicePixelRatio: 1.5,
        navigator: { clipboard: { writeText: async text => { writes.push(text); } } },
        setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        matchMedia(query) {
            if (!queries.has(query)) queries.set(query, Object.assign(new Target(), { matches: false }));
            return queries.get(query);
        },
        Worker: supportsWorker ? class Worker extends Target {
            messages = [];
            constructor(url, options) {
                super();
                this.url = url;
                this.options = options;
                workers.push(this);
            }
            postMessage(data, transfer) {
                this.messages.push({ data, transfer });
                if (connect) queueMicrotask(() => { if (!this.terminated) scope.emit('message', { data }); });
            }
            terminate() { this.terminated = true; }
        } : undefined,
        ResizeObserver: class ResizeObserver {
            constructor(callback) { this.callback = callback; sizes.push(this); }
            observe(node) { this.node = node; }
            disconnect() { this.disconnected = true; }
        },
    });
    const container = document.createElement('main');
    if (connect) installWorker(scope, url => load(url, scope.__runeWorker));
    return {
        scope, document, window, container, timers, queries, sizes, writes, workers,
        launch: options => launchRuneWorker({ container, appUrl: './app.mjs', ...options }),
        runTimers() {
            for (const [id, fn] of [...timers]) {
                timers.delete(id);
                fn();
            }
        },
    };
}

test('installs the context before imports, transfers two surfaces and ports, and waits for explicit start', async () => {
    const beforeApp = deferred();
    const explicit = deferred();
    const { port1, port2 } = new MessageChannel();
    const calls = [];
    let context;
    let h;
    h = harness({
        async load(url, host) {
            context = host;
            calls.push(url.split('/').at(-1));
            const worker = h.workers[0];
            assert.equal(host.ports.telemetry, port2);
            assert.deepEqual(host.startupData, { example: ['demo'] });
            assert.equal(host.dark, true);
            assert.equal(host.visible, true);
            assert.equal(host.width, 302);
            assert.equal(host.height, 150);
            if (url.endsWith('first.mjs')) {
                assert.equal(worker.messages.length, 1);
                await beforeApp.promise;
            }
            if (url.endsWith('app.mjs')) {
                assert.equal(worker.messages.at(-1).data.kind, 'startApp');
                return {
                    default(options) {
                        calls.push('default');
                        assert.deepEqual(options, { module_or_path: 'https://example.test/app/app.wasm' });
                        host.event = event => calls.push(event.type);
                    },
                    async run() {
                        calls.push('run');
                        host.send('ready', null);
                        await explicit.promise;
                    },
                };
            }
            return {};
        },
    });
    h.window.matchMedia('(prefers-color-scheme: dark)').matches = true;
    const handle = h.launch({
        wasmUrl: './app.wasm', preStart: ['./first.mjs', './second.mjs'], ports: { telemetry: port2 },
        startupData: { example: ['demo'] }, startExport: 'run',
    });
    let outcome;
    void handle.ready.then(value => { outcome = value; });
    await flush();
    assert.deepEqual(calls, ['first.mjs']);
    const worker = h.workers[0];
    assert.match(worker.url.pathname, /\/bootstrap\.mjs$/);
    assert.deepEqual(worker.options, { type: 'module', name: 'rune' });
    assert.deepEqual(worker.messages[0].transfer, [context.cpu, context.gpu, port2]);
    assert.notEqual(context.cpu, context.gpu);

    beforeApp.resolve();
    await flush();
    assert.deepEqual(calls, ['first.mjs', 'second.mjs', 'app.mjs', 'default', 'run']);
    assert.equal(outcome, undefined);
    explicit.resolve();
    assert.equal(await handle.ready, 'worker');

    const [cpu, gpu] = h.container.children[0].children;
    assert.equal(gpu.style.opacity, '0');
    assert.equal(context.send('gpu', null), true);
    await flush();
    assert.deepEqual([cpu.style.opacity, gpu.style.opacity], ['0', '1']);
    assert.equal(context.send('cpu', null), true);
    await flush();
    assert.deepEqual([cpu.style.opacity, gpu.style.opacity], ['1', '0']);

    handle.shutdown();
    handle.shutdown();
    await flush();
    assert.equal(calls.at(-1), 'shutdown');
    assert.equal(worker.terminated, true);
    assert.equal(worker.listenerCount(), 0);
    assert.equal(h.document.listenerCount(), 0);
    assert.equal(h.window.listenerCount(), 0);
    assert.equal(h.sizes[0].disconnected, true);
    assert.equal(h.container.children.length, 0);
    assert.equal(h.scope.__runeWorker, undefined);
    assert.equal(h.timers.size, 0);
    assert.equal(context.send('gpu', null), false);
    port1.close();
});

test('forwards scoped input, IME, clipboard, focus, visibility, color scheme and DPR', async () => {
    const events = [];
    const gestures = [];
    let context;
    const h = harness({ load: async (_url, host) => ({ default(...args) {
        assert.deepEqual(args, []);
        context = host;
        host.event = event => {
            if (event.type === 'resize') assert.deepEqual([host.width, host.height, host.scale], [event.width, event.height, event.scale]);
            if (event.type === 'colorScheme') assert.equal(host.dark, event.dark);
            events.push(event);
        };
        host.send('ready', null);
    } }) });
    const handle = h.launch({ onGesture: event => gestures.push(event.type) });
    await handle.ready;
    const root = h.container.children[0];
    const field = root.children[2];
    const pointer = { clientX: 16, clientY: 28, pointerId: 7, pointerType: 'pen', isPrimary: true, button: 0, buttons: 1, pressure: 0.75 };
    root.emit('pointerdown', pointer);
    root.emit('pointerup', { ...pointer, buttons: 0, isTrusted: false });
    assert.equal(root.capture, 7);
    assert.deepEqual(gestures, ['pointerdown']);
    assert.equal(root.emit('wheel', { clientX: 16, clientY: 28, deltaMode: 1, deltaX: 0, deltaY: 2 }).defaultPrevented, true);
    context.send('cursor', 'crosshair');
    context.send('textInput', true);
    await flush();
    assert.equal(root.style.cursor, 'crosshair');
    assert.equal(h.document.activeElement, field);
    assert.equal(field.hidden, false);

    root.emit('keydown', { target: field, key: 'a', code: 'KeyA' });
    field.emit('input', { data: 'a', inputType: 'insertText' });
    field.emit('compositionstart', { data: '' });
    field.emit('compositionupdate', { data: '仮' });
    field.emit('input', { data: '仮', isComposing: true });
    field.emit('compositionend', { data: '仮' });
    field.emit('input', { data: '仮', inputType: 'insertText' });
    field.emit('input', { data: '仮', inputType: 'insertFromComposition' });
    root.emit('keydown', { target: field, key: 'v', code: 'KeyV', metaKey: true });
    root.emit('paste', { target: field, clipboardData: { getData: () => 'pasted' } });
    field.emit('input', { data: 'pasted', inputType: 'insertFromPaste' });
    root.emit('copy', { target: field });
    root.emit('cut', { target: field });
    root.emit('keyup', { target: field, key: 'v', code: 'KeyV' });


    h.document.visibilityState = 'hidden';
    h.document.emit('visibilitychange');
    const scheme = h.queries.get('(prefers-color-scheme: dark)');
    scheme.matches = true;
    scheme.emit('change');
    h.window.devicePixelRatio = 2;
    h.queries.get('(resolution: 1.5dppx)').emit('change');
    root.rect = { ...root.rect, width: 320 };
    h.sizes[0].callback();
    h.window.emit('blur');
    await flush();
    assert.deepEqual(events.map(event => event.type === 'richClipboard' ? event.value.kind : event.type), [
        'focus', 'pointerdown', 'pointerup', 'wheel', 'keydown', 'input',
        'compositionstart', 'compositionupdate', 'compositionend', 'keydown',
        'paste', 'copy', 'cut', 'keyup', 'visibility', 'colorScheme', 'resize', 'focus',
    ]);
    assert.deepEqual(events[1], {
        type: 'pointerdown', x: 6, y: 8, pointerId: 7, pointerType: 'pen', isPrimary: true,
        button: 0, buttons: 1, pressure: 0.75, tangentialPressure: 0, tiltX: 0, tiltY: 0, twist: 0,
        width: 1, height: 1, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    });
    assert.equal(events[4].textInput, true);
    assert.deepEqual(events[8], { type: 'compositionend', text: '仮' });
    assert.deepEqual(events[16], { type: 'resize', width: 640, height: 200, scale: 2 });
    assert.equal(events[10].value.html, 'pasted');
    assert.equal(events[10].value.text, 'pasted');
    assert.equal(context.cpu.width, 302);
    handle.shutdown();
    await flush();
});

test('falls back before app import and disposes a late fallback result', async () => {
    const gate = deferred();
    const errors = [];
    let disposed = 0;
    const h = harness({ load: async () => { throw new Error('pre-start failed'); } });
    const handle = h.launch({
        preStart: ['./telemetry.mjs'],
        onError: error => errors.push(error.message),
        async fallback({ container, error }) {
            assert.equal(container.children.length, 0);
            assert.equal(error.message, 'pre-start failed');
            await gate.promise;
            return () => { disposed++; };
        },
    });
    const aborted = assert.rejects(handle.ready, { name: 'AbortError' });
    await flush();
    assert.deepEqual(errors, ['pre-start failed']);
    assert.equal(h.workers[0].terminated, true);
    handle.shutdown();
    gate.resolve();
    await aborted;
    await flush();
    assert.equal(disposed, 1);
});

test('missing worker capabilities and a pre-app timeout both allow fallback', async () => {
    const missing = harness({ supportsWorker: false });
    let disposed = false;
    const a = missing.launch({ fallback: () => () => { disposed = true; } });
    assert.equal(await a.ready, 'fallback');
    a.shutdown();
    assert.equal(disposed, true);
    assert.equal(missing.workers.length, 0);

    const blocked = deferred();
    const h = harness({ load: () => blocked.promise });
    const b = h.launch({ preStart: ['./slow.mjs'], fallback() {} });
    await flush();
    h.runTimers();
    assert.equal(await b.ready, 'fallback');
    assert.equal(h.workers[0].terminated, true);
    b.shutdown();
    blocked.resolve({});
});

test('app import, explicit start, and post-ready failures never launch fallback', async () => {
    for (const stage of ['import', 'start', 'running']) {
        const errors = [];
        const h = harness({ async load(_url, host) {
            if (stage === 'import') throw new Error(stage);
            return {
                default() { host.send('ready', null); },
                run() { if (stage === 'start') throw new Error(stage); },
            };
        } });
        const handle = h.launch({
            startExport: 'run', onError: error => errors.push(error.message),
            fallback: () => assert.fail('fallback must be disabled before import'),
        });
        if (stage === 'running') {
            assert.equal(await handle.ready, 'worker');
            h.scope.__runeWorker.send('error', stage);
            await flush();
            assert.equal(await handle.ready, 'worker');
        } else {
            await assert.rejects(handle.ready, { message: stage });
        }
        assert.deepEqual(errors, [stage]);
        assert.equal(h.workers[0].terminated, true);
        assert.equal(h.container.children.length, 0);
        handle.shutdown();
    }
});

test('shutdown interrupts pre-start and terminates an unresponsive worker at the deadline', async () => {
    const pending = deferred();
    const imports = [];
    const h = harness({ load(url) { imports.push(url); return pending.promise; } });
    const a = h.launch({ preStart: ['./pending.mjs'] });
    const aborted = assert.rejects(a.ready, { name: 'AbortError' });
    await flush();
    a.shutdown();
    await aborted;
    await flush();
    pending.resolve({});
    await flush();
    assert.equal(imports.length, 1);
    assert.equal(h.workers[0].terminated, true);

    const stalled = harness({ connect: false });
    const b = stalled.launch();
    const stalledAbort = assert.rejects(b.ready, { name: 'AbortError' });
    b.shutdown();
    assert.equal(stalled.workers[0].messages.at(-1).data.kind, 'shutdown');
    stalled.runTimers();
    await stalledAbort;
    assert.equal(stalled.workers[0].terminated, true);
});

test('bounds queued input while WASM is unavailable and rejects malformed protocol packets', async () => {
    const h = harness({ connect: false });
    const a = h.launch({ fallback() {} });
    const root = h.container.children[0];
    for (let i = 0; i < 65; i++) root.emit('keydown', { key: '1', code: 'Digit1' });
    assert.equal(h.workers[0].messages.length, 2);
    root.emit('keydown', { key: '1', code: 'Digit1' });
    assert.equal(await a.ready, 'fallback');
    assert.equal(h.workers[0].terminated, true);
    a.shutdown();

    const bad = harness({ connect: false });
    const b = bad.launch();
    bad.workers[0].emit('message', { data: { kind: 'batch', seq: 1, items: [{ type: 'cursor', value: {} }] } });
    await assert.rejects(b.ready, /Invalid Rune worker protocol message/);
    b.shutdown();
});

test('holds input until Rust installs its callback and coalesces queued moves', async () => {
    let context;
    const h = harness({ load: async (_url, host) => ({ default() {
        context = host;
        host.send('ready', null);
    } }) });
    const handle = h.launch();
    const root = h.container.children[0];
    root.emit('keydown', { key: 'a', code: 'KeyA' });
    for (let i = 0; i < 80; i++) {
        root.emit('pointermove', {
            clientX: 10 + i, clientY: 20, pointerId: 1, pointerType: 'mouse', button: -1, buttons: 0,
        });
    }
    root.emit('keyup', { key: 'a', code: 'KeyA' });
    await handle.ready;
    assert.equal(h.workers[0].messages.filter(message => message.data.kind === 'batch').length, 1);
    const events = [];
    context.event = event => events.push(event);
    await flush();
    assert.deepEqual(events.map(event => event.type), ['keydown', 'pointermove', 'keyup']);
    assert.equal(events[1].x, 79);
    handle.shutdown();
    await flush();
});

test('rejects invalid startup data before creating a worker or mounting DOM', () => {
    const h = harness();
    const cyclic = {};
    cyclic.self = cyclic;
    for (const startupData of [cyclic, { limit: 'x'.repeat(65_537) }, new Map(), Array(4)]) {
        assert.throws(() => h.launch({ startupData }), /Invalid Rune worker launch options/);
    }
    assert.equal(h.container.children.length, 0);
    assert.equal(h.workers.length, 0);
});

test('island ports isolate input and restore the target without importing a second app', async () => {
    // Preserve the fake OffscreenCanvas prototype across the simulated transfer.
    class Port extends Target {
        start() {}
        close() { this.closed = true; }
        postMessage(data) {
            queueMicrotask(() => { if (!this.peer.closed) this.peer.emit('message', {data}); });
        }
    }
    const primary = [];
    let context;
    let starts = 0;
    const h = harness({load: async (_, host) => ({default() {
        starts++;
        context = host;
        context.event = event => primary.push(event.type);
        context.send('ready', null);
    }})});
    h.window.MessagePort = Port;
    h.scope.MessageChannel = class {
        constructor() {
            this.port1 = new Port();
            this.port2 = new Port();
            this.port1.peer = this.port2;
            this.port2.peer = this.port1;
        }
    };
    const original = h.document.createElement('canvas');
    original.attributes = [];
    original.isConnected = true;
    let target = original;
    function replace(next) {
        target = next;
        next.replaceWith = replace;
    }
    original.replaceWith = replace;
    h.document.getElementById = id => id === 'pane' ? target : null;
    const session = h.launch();
    await session.ready;
    await assert.rejects(context.mountIsland('absent'), /connected canvas/);
    for (let n = 0; n < 2; n++) {
        const child = await context.mountIsland('pane');
        await assert.rejects(context.mountIsland('pane'), /already mounted/);
        const events = [];
        child.event = event => events.push(event.type);
        child.send('ready', null);
        const root = target.children[0];
        root.emit('keydown', {key: 'a', code: 'KeyA'});
        child.send('cursor', 'grab');
        await flush();
        assert.equal(root.style.cursor, 'grab');
        assert.deepEqual(events, ['keydown']);
        assert.deepEqual(primary, []);
        child.detach();
        await flush();
        assert.deepEqual(events, ['keydown', 'shutdown']);
        assert.equal(target, original);
        assert.equal(root.listenerCount(), 0);
    }
    assert.equal(starts, 1);
    assert.equal(h.workers.length, 1);
    session.shutdown();
});

test('browser preferences and commands stay scoped to the mounted surface', async () => {
    const events = [];
    let context;
    const h = harness({load: async (_, host) => ({default() {
        context = host;
        context.event = event => events.push(event.value);
        context.send('ready', null);
    }})});
    const session = h.launch();
    await session.ready;
    assert.equal(context.href, h.document.baseURI);
    assert.equal(context.reduced, false);
    const media = h.queries.get('(prefers-reduced-motion: reduce)');
    media.matches = true;
    media.emit('change');
    h.window.emit('offline');
    context.send('browser', {kind: 'title', title: 'Edited'});
    context.send('browser', {kind: 'confirm', active: true});
    await flush();
    assert.equal(h.document.title, 'Edited');
    assert.equal(events[0].reduced, true);
    assert.equal(events[1].kind, 'network');
    assert.equal(h.window.emit('beforeunload').defaultPrevented, true);
    session.shutdown();
    assert.equal(h.window.emit('beforeunload').defaultPrevented, false);
    assert.equal(media.listenerCount(), 0);
});

test('caret and bounded edit mirror preserve backward selection and hide secure values', async () => {
    const events = [];
    let context;
    const h = harness({load: async (_, host) => ({default() {
        context = host;
        context.event = event => events.push(event);
        context.send('ready', null);
    }})});
    const session = h.launch();
    await session.ready;
    const field = h.container.children[0].children[2];
    field.setSelectionRange = (selectionStart, selectionEnd, selectionDirection) => {
        Object.assign(field, {selectionStart, selectionEnd, selectionDirection});
        field.emit('select');
    };
    const mirror = {revision: 10, text: 'a\r\nb', anchor: 4, focus: 1, mode: 'text',
        autocomplete: 'off', secure: false, reset: false};
    context.send('caret', {x: 40, y: 80, w: 0, h: 14});
    context.send('mirror', mirror);
    context.send('textInput', true);
    await flush();
    assert.equal(field.style.top, '80px');
    assert.equal(field.style.width, '1px');
    assert.equal(field.value, 'a\nb');
    assert.equal(field.selectionDirection, 'backward');
    assert.equal(field.selectionEnd, 3);
    field.setSelectionRange(2, 2, 'forward');
    await flush();
    assert.deepEqual(events, [{type: 'selection', revision: 10, anchor: 3, focus: 3}]);
    assert.equal(context.send('mirror', {...mirror, secure: true}), false);
    assert.equal(context.send('mirror', {...mirror, secure: true, text: '', anchor: 0, focus: 0}), true);
    await flush();
    assert.equal(field.value, '');
    assert.equal(field.spellcheck, false);
    session.shutdown();
});
