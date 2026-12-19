import { mountIsland, MAX_ISLANDS } from './islands.mjs';
import { snapshot } from './browser.mjs';
import { installInput } from './input.mjs';
import {
    services, VERSION, MAX_IMPORTS, MAX_PORTS, coalesceInput, control, mailbox, object,
    validInput, validOutput, validPortName, validSize, validStartupData, validStartExport, validUrl,
} from './protocol.mjs';

const BOOTSTRAP_URL = new URL('./bootstrap.mjs', import.meta.url);
const SHUTDOWN_TIMEOUT = 100;

/**
 * @typedef {null | boolean | number | string | StartupData[] | {[key: string]: StartupData}} StartupData
 * @typedef {() => void} Disposer
 * @typedef {object} WorkerHostOptions
 * @property {HTMLElement} container
 * @property {URL | string} appUrl
 * @property {URL | string | null} [wasmUrl]
 * @property {(URL | string)[]} [preStart]
 * @property {Record<string, MessagePort>} [ports]
 * @property {StartupData} [startupData]
 * @property {string | null} [startExport]
 * @property {(event: PointerEvent | KeyboardEvent) => void} [onGesture]
 * @property {(context: {container: HTMLElement, error: Error}) => void | Disposer | Promise<void | Disposer>} [fallback]
 * @property {(error: unknown) => void} [onError]
 * @property {number} [startupTimeoutMs]
 */

/**
 * @param {WorkerHostOptions} options
 * @returns {{ready: Promise<'worker' | 'fallback'>, shutdown: () => void}}
 */
export function launchRuneWorker({
    container, appUrl, wasmUrl = null, loaders = {}, preStart = [], ports = {}, startupData = null,
    startExport = null, onGesture, fallback, onError, startupTimeoutMs = 15_000,
}, island) {
    const document = container?.ownerDocument;
    const window = document?.defaultView;
    if (!window || !(container instanceof window.HTMLElement)) {
        throw new TypeError('Expected a Rune worker container element in a document');
    }
    function absoluteUrl(value) {
        if (typeof value !== 'string' && !(value instanceof URL) && !(value instanceof window.URL)) {
            throw new TypeError('Expected a Rune worker module or wasm URL');
        }
        const url = new URL(value, document.baseURI).href;
        if (!validUrl(url)) throw new RangeError('Rune worker URL exceeds protocol bounds');
        return url;
    }

    appUrl = absoluteUrl(appUrl);
    wasmUrl = wasmUrl === null ? null : absoluteUrl(wasmUrl);
    if (!Array.isArray(preStart) || preStart.length > MAX_IMPORTS) {
        throw new TypeError('Expected up to 16 Rune worker pre-start module URLs');
    }
    preStart = Array.from(preStart, absoluteUrl);
    if (!object(ports) || !validStartupData(startupData) || !validStartExport(startExport)) {
        throw new TypeError('Invalid Rune worker launch options');
    }
    const portEntries = Object.entries(ports);
    const portList = portEntries.map(([, port]) => port);
    if (portEntries.length > MAX_PORTS || portEntries.some(([name, port]) => !validPortName(name)
        || typeof window.MessagePort !== 'function' || !(port instanceof window.MessagePort))
        || new Set(portList).size !== portList.length) {
        throw new TypeError('Expected up to 16 distinct named Rune worker MessagePorts');
    }
    if (!Number.isInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 120_000) {
        throw new RangeError('Rune worker startup timeout must be between 1 and 120000 ms');
    }
    for (const hook of [onGesture, fallback, onError]) {
        if (hook !== undefined && typeof hook !== 'function') throw new TypeError('Expected a Rune worker callback');
    }

    const { promise: ready, resolve, reject } = deferred();
    let phase = island ? 'starting-app' : 'starting';
    let worker;
    let channel;
    let root;
    let startupTimer;
    let disposeFallback;
    const cleanup = [];
    const active = () => phase === 'starting' || phase === 'starting-app' || phase === 'running';

    function report(error) {
        try {
            onError?.(error);
        } catch { /* The observer cannot take over the host lifecycle. */ }
    }

    function teardown() {
        window.clearTimeout(startupTimer);
        channel?.stop();
        channel = undefined;
        while (cleanup.length) cleanup.pop()();
        root?.remove();
        root = undefined;
    }

    function dispose(disposer) {
        try {
            disposer?.();
        } catch (error) {
            report(error);
        }
    }

    function fail(reason) {
        if (!active()) return;
        const error = reason instanceof Error ? reason : new Error(String(reason));
        const canFallback = phase === 'starting' && fallback;
        phase = canFallback ? 'fallback' : 'failed';
        teardown();
        if (island) {
            island.port.postMessage({kind: 'shutdown'});
            island.port.close();
            island.close();
        }
        else worker?.terminate();
        worker = undefined;
        report(error);
        if (!canFallback) {
            reject(error);
            return;
        }
        if (phase !== 'fallback') return;
        let result;
        try {
            result = fallback({ container, error }, () => phase === 'stopped');
        } catch (cause) {
            fallbackFailed(cause);
            return;
        }
        Promise.resolve(result).then(disposer => {
            if (disposer != null && typeof disposer !== 'function') {
                fallbackFailed(new TypeError('Expected a Rune worker fallback disposer'));
                return;
            }
            if (phase === 'stopped') dispose(disposer);
            else {
                disposeFallback = disposer;
                resolve('fallback');
            }
        }, fallbackFailed);
    }

    function fallbackFailed(error) {
        if (phase !== 'fallback') return;
        phase = 'failed';
        reject(error);
        report(error);
    }

    function shutdown() {
        if (phase === 'stopped') return;
        phase = 'stopped';
        teardown();
        if (worker) {
            const closing = worker;
            worker = undefined;
            function terminate() {
                window.clearTimeout(timer);
                closing.removeEventListener('message', onStopped);
                if (island) closing.close();
                else closing.terminate();
            }
            function onStopped({ data }) {
                if (control(data, 'stopped')) terminate();
            }
            closing.addEventListener('message', onStopped);
            const timer = window.setTimeout(terminate, SHUTDOWN_TIMEOUT);
            try {
                closing.postMessage({ kind: 'shutdown' });
            } catch {
                terminate();
            }
        }
        dispose(disposeFallback);
        disposeFallback = undefined;
        reject(new DOMException('Rune worker host was shut down', 'AbortError'));
    }

    function listen(target, type, listener, options) {
        target.addEventListener(type, listener, options);
        cleanup.push(() => target.removeEventListener(type, listener, options));
    }

    function start() {
        if (typeof window.Worker !== 'function' || typeof window.ResizeObserver !== 'function'
            || typeof window.HTMLCanvasElement?.prototype.transferControlToOffscreen !== 'function') {
            throw new Error('Rune worker requires module Workers, OffscreenCanvas transfer and ResizeObserver');
        }

        root = document.createElement('div');
        root.tabIndex = 0;
        Object.assign(root.style, {
            ...(container === document.body ? { position: 'fixed', inset: '0' } : { position: 'relative' }),
            width: '100%', height: '100%', overflow: 'hidden',
            touchAction: 'none', userSelect: 'none',
        });
        const cpu = document.createElement('canvas');
        const gpu = document.createElement('canvas');
        for (const canvas of [cpu, gpu]) {
            canvas.setAttribute('aria-hidden', 'true');
            Object.assign(canvas.style, {
                position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none',
            });
        }
        gpu.style.opacity = '0';

        const field = document.createElement('textarea');
        field.hidden = true;
        field.tabIndex = -1;
        field.setAttribute('aria-label', 'Rune text input');
        Object.assign(field.style, {
            position: 'absolute', left: '0', top: '0', width: '1px', height: '1px',
            padding: '0', border: '0', opacity: '0', pointerEvents: 'none', fontSize: '16px',
        });
        root.append(cpu, gpu, field);
        container.append(root);

        let size = measure();
        let visible = document.visibilityState !== 'hidden';
        const scheme = window.matchMedia('(prefers-color-scheme: dark)');
        let dark = scheme.matches;
        for (const canvas of [cpu, gpu]) {
            canvas.width = size.width;
            canvas.height = size.height;
        }

        const islands = new Map();
        cleanup.push(() => { for (const close of islands.values()) close(); });
        const launched = island?.port ?? new window.Worker(BOOTSTRAP_URL, { type: 'module', name: 'rune' });
        worker = launched;
        channel = mailbox({
            post: message => launched.postMessage(message),
            incoming: validOutput,
            outgoing: validInput,
            receive: onOutput,
            coalesce: coalesceInput,
            fail,
        });
        const mounted = new Map();
        for (const [type, service] of Object.entries(services)) {
            const handle = service.mount(root, value => channel?.send({type, value}), report);
            cleanup.push(() => dispose(handle.dispose));
            mounted.set(type, handle);
        }
        const input = installInput(root, field, { listen, emit: event => channel?.send(event), onGesture, report });
        listen(launched, 'message', ({ data }) => {
            if (island && control(data, 'detach')) {
                island.close();
            } else if (!island && data?.kind === 'mountIsland' && data.port instanceof window.MessagePort) {
                const {id, port} = data;
                try {
                    if (typeof id !== 'string' || !id || id.length > 4096 || islands.has(id)
                        || islands.size >= MAX_ISLANDS) throw new Error('Invalid Rune island target');
                    const close = mountIsland(document, id, port, launchRuneWorker, onGesture, report, () => islands.delete(id));
                    islands.set(id, close);
                } catch (error) {
                    port.postMessage({kind: 'failure', message: error.message});
                    port.close();
                    report(error);
                }
            } else if (control(data, 'startingApp') && phase === 'starting') {
                phase = 'starting-app';
                try {
                    launched.postMessage({ kind: 'startApp' });
                } catch (error) {
                    fail(error);
                }
            } else if (object(data) && data.kind === 'failure' && typeof data.message === 'string'
                && data.message.length <= 2_048 && Object.keys(data).length === 2) {
                fail(new Error(data.message));
            } else {
                channel.handle(data);
            }
        });
        listen(launched, 'error', event => {
            event.preventDefault();
            fail(new Error(event.message || 'Rune worker could not run'));
        });
        listen(launched, 'messageerror', () => fail(new Error('Could not decode a Rune worker message')));

        island?.port.start();
        const cpuSurface = cpu.transferControlToOffscreen();
        const gpuSurface = gpu.transferControlToOffscreen();
        launched.postMessage({
            kind: 'init', version: VERSION, appUrl, wasmUrl, loaders, preStart, startExport, startupData,
            browser: snapshot(document), ports: Object.fromEntries(portEntries), cpu: cpuSurface, gpu: gpuSurface, size, visible, dark,
            focused: document.hasFocus() && root.contains(document.activeElement),
        }, [cpuSurface, gpuSurface, ...portList]);

        const observer = new window.ResizeObserver(resize);
        cleanup.push(() => observer.disconnect());
        observer.observe(root);
        listen(window, 'resize', resize);
        let unwatchDpr = () => {};
        cleanup.push(() => unwatchDpr());
        watchDpr();
        listen(document, 'visibilitychange', () => {
            const next = document.visibilityState !== 'hidden';
            if (visible === next) return;
            visible = next;
            channel.send({ type: 'visibility', visible });
        });
        listen(scheme, 'change', () => {
            if (dark === scheme.matches) return;
            dark = scheme.matches;
            channel.send({ type: 'colorScheme', dark });
        });
        startupTimer = window.setTimeout(() => fail(new Error('Rune worker did not paint before the startup deadline')), startupTimeoutMs);

        function measure() {
            const { width, height } = root.getBoundingClientRect();
            const scale = window.devicePixelRatio || 1;
            const size = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
            if (!validSize(size)) throw new RangeError('Rune worker canvas size exceeds protocol bounds');
            return size;
        }

        function resize() {
            if (!active()) return;
            let next;
            try {
                next = measure();
            } catch (error) {
                fail(error);
                return;
            }
            if (size.width === next.width && size.height === next.height && size.scale === next.scale) return;
            size = next;
            channel.send({ type: 'resize', ...size });
        }

        function watchDpr() {
            const media = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
            function change() {
                unwatchDpr();
                resize();
                if (active()) watchDpr();
            }
            media.addEventListener('change', change);
            unwatchDpr = () => media.removeEventListener('change', change);
        }

        function onOutput({ type, value }) {
            if (mounted.has(type)) {
                mounted.get(type).receive(value);
                return;
            }
            switch (type) {
                case 'ready':
                    if (phase === 'starting-app') {
                        phase = 'running';
                        window.clearTimeout(startupTimer);
                        resolve('worker');
                    } else if (phase === 'starting') {
                        fail(new Error('Rune worker painted before app startup'));
                    }
                    break;
                case 'gpuFallback':
                    cpu.dispatchEvent(new window.CustomEvent('runegpufallback', {
                        detail: value, bubbles: true, cancelable: true,
                    }));
                    break;
                case 'gpu':
                case 'cpu':
                    cpu.style.opacity = type === 'cpu' ? '1' : '0';
                    gpu.style.opacity = type === 'gpu' ? '1' : '0';
                    break;
                case 'cursor':
                    root.style.cursor = value;
                    break;
                case 'mirror':
                    input.syncMirror(value);
                    break;
                case 'caret':
                    input.caret(value);
                    break;
                case 'textInput':
                    input.setTextInput(value);
                    break;
                case 'error':
                    fail(new Error(value));
                    break;
            }
        }
    }

    try {
        start();
    } catch (error) {
        fail(error);
    }
    return { ready, shutdown };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}
