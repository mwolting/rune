import { validSnapshot } from './browser.mjs';
import { MAX_ISLANDS } from './islands.mjs';
import { initialize } from './startup.mjs';
import {
    VERSION, MAX_IMPORTS, MAX_PORTS, coalesceOutput, control, errorMessage, mailbox, object,
    validInput, validOutput, validPortName, validSize, validStartupData, validStartExport, validUrl,
} from './protocol.mjs';

function validLoaders(loaders = {}) {
    if (!object(loaders)) return false;
    switch (Object.keys(loaders).sort().join(',')) {
        case '': return true;
        case 'variants': return validUrl(loaders.variants);
        case 'chunkLoader,manifest': return validUrl(loaders.chunkLoader) && validUrl(loaders.manifest);
        default: return false;
    }
}

function validInit(message, scope) {
    if (!object(message) || message.kind !== 'init' || message.version !== VERSION
        || !validSnapshot(message.browser) || !validLoaders(message.loaders) || !validUrl(message.appUrl) || (message.wasmUrl !== null && !validUrl(message.wasmUrl))
        || !Array.isArray(message.preStart) || message.preStart.length > MAX_IMPORTS
        || !Array.from(message.preStart).every(validUrl)
        || !validStartupData(message.startupData) || !validStartExport(message.startExport)
        || !validSize(message.size) || typeof message.visible !== 'boolean'
        || typeof message.focused !== 'boolean' || typeof message.dark !== 'boolean' || !object(message.ports)
        || !(message.cpu instanceof scope.OffscreenCanvas) || !(message.gpu instanceof scope.OffscreenCanvas)
        || message.cpu === message.gpu) return false;
    const entries = Object.entries(message.ports);
    return entries.length <= MAX_PORTS
        && entries.every(([name, port]) => validPortName(name) && port instanceof scope.MessagePort)
        && new Set(entries.map(([, port]) => port)).size === entries.length;
}

export function installWorker(scope, load = url => import(url)) {
    installSurface(scope, load, scope);
}

function installSurface(scope, load, endpoint, child) {
    let phase = 'waiting';
    let context;
    let callback;
    let permitImport;
    let announcedReady = false;
    let surface = 'cpu';
    const channel = mailbox({
        post: message => endpoint.postMessage(message),
        incoming: validInput,
        outgoing: validOutput,
        canReceive: () => phase === 'running' && typeof callback === 'function',
        coalesce: coalesceOutput,
        receive(event) {
            switch (event.type) {
                case 'browser':
                    if (event.value.kind === 'location') scope.__runeWorker.href = event.value.href;
                    break;
                case 'resize':
                    context.width = event.width;
                    context.height = event.height;
                    context.scale = event.scale;
                    break;
                case 'focus':
                    context.focused = event.focused;
                    break;
                case 'visibility':
                    context.visible = event.visible;
                    break;
                case 'colorScheme':
                    context.dark = event.dark;
                    break;
            }
            callback(event);
        },
        fail,
    });

    function stop() {
        phase = 'stopped';
        if (context) {
            context.closed = true;
            context.dispose?.();
        }
        child?.release();
        permitImport?.();
        permitImport = undefined;
        channel.stop();
        endpoint.removeEventListener('message', onMessage);
        endpoint.removeEventListener('messageerror', onMessageError);
        endpoint.removeEventListener('unhandledrejection', onRejection);
        if (context) {
            for (const port of Object.values(context.ports)) port.close();
            if (scope.__runeWorker === context) delete scope.__runeWorker;
        }
        callback = undefined;
    }

    function fail(error) {
        if (phase === 'stopped') return;
        child?.reject(error);
        stop();
        endpoint.postMessage({ kind: 'failure', message: errorMessage(error) });
        endpoint.close?.();
    }

    function send(type, value) {
        const message = { type, value };
        if (phase === 'stopped' || !validOutput(message)) return false;
        if (type === 'error') {
            fail(new Error(value));
            return true;
        }
        if (type === 'ready') {
            if (announcedReady) return true;
            announcedReady = true;
            if (phase !== 'running') return true;
        }
        if (type === 'gpu' || type === 'cpu') {
            if (surface === type) return true;
            surface = type;
        }
        return channel.send(message);
    }

    async function start(message) {
        phase = 'starting';
        try {
            if (!validInit(message, scope)) throw new Error('Invalid Rune worker launch message');
            const { cpu, gpu, size, visible, focused, dark, startupData } = message;
            const ports = Object.freeze(Object.assign(Object.create(null), message.ports));
            context = { cpu, gpu, ...message.browser, ...size, visible, focused, dark, startupData, ports, send };
            Object.defineProperty(context, 'event', {
                enumerable: true,
                get: () => callback,
                set: value => {
                    if (value != null && typeof value !== 'function') throw new TypeError('Expected a Rune worker event callback');
                    callback = value;
                    queueMicrotask(channel.resume);
                },
            });
            if (child) {
                phase = 'running';
                context.detach = () => endpoint.postMessage({kind: 'detach'});
                child.resolve(context);
                return;
            }
            const islands = new Set();
            context.mountIsland = id => new Promise((resolve, reject) => {
                if (phase === 'stopped' || islands.size >= MAX_ISLANDS || islands.has(id)) {
                    throw new Error('Rune island unavailable or already mounted: ' + id);
                }
                const {port1, port2} = new scope.MessageChannel();
                islands.add(id);
                installSurface(scope, load, port1, {resolve, reject, release: () => islands.delete(id)});
                port1.start();
                endpoint.postMessage({kind: 'mountIsland', id, port: port2}, [port2]);
            });
            scope.__runeWorker = context;

            for (const url of message.preStart) {
                await load(url);
                if (phase === 'stopped') return;
            }
            phase = 'app-permission';
            await new Promise(resolve => {
                permitImport = resolve;
                endpoint.postMessage({ kind: 'startingApp' });
            });
            if (phase === 'stopped') return;
            await initialize(message, load, () => phase === 'stopped');
            if (phase === 'stopped') return;
            phase = 'running';
            if (announcedReady) channel.send({ type: 'ready', value: null });
            channel.resume();
        } catch (error) {
            fail(error);
        }
    }

    function onMessage({ data }) {
        if (child && phase === 'waiting' && data?.kind === 'failure') {
            child.reject(new Error(data.message));
            stop();
            endpoint.close();
        } else if (control(data, 'shutdown')) {
            try {
                callback?.({ type: 'shutdown' });
            } catch {
                // The document has already begun unmounting.
            } finally {
                stop();
                endpoint.postMessage({ kind: 'stopped' });
                endpoint.close?.();
            }
        } else if (control(data, 'startApp') && phase === 'app-permission') {
            phase = 'initializing';
            const resume = permitImport;
            permitImport = undefined;
            resume();
        } else if (phase === 'waiting') {
            void start(data);
        } else {
            channel.handle(data);
        }
    }

    function onMessageError() {
        fail(new Error('Could not decode a Rune worker host message'));
    }

    function onRejection(event) {
        event.preventDefault();
        fail(event.reason);
    }

    endpoint.addEventListener('message', onMessage);
    endpoint.addEventListener('messageerror', onMessageError);
    endpoint.addEventListener('unhandledrejection', onRejection);
}

if (typeof DedicatedWorkerGlobalScope === 'function' && globalThis instanceof DedicatedWorkerGlobalScope) {
    installWorker(globalThis);
}
