import {
    VERSION, MAX_IMPORTS, MAX_PORTS, coalesceOutput, control, errorMessage, mailbox, object,
    validInput, validOutput, validPortName, validSize, validStartupData, validStartExport, validUrl,
} from './protocol.mjs';

function validInit(message, scope) {
    if (!object(message) || message.kind !== 'init' || message.version !== VERSION
        || !validUrl(message.appUrl) || (message.wasmUrl !== null && !validUrl(message.wasmUrl))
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
    let phase = 'waiting';
    let context;
    let callback;
    let permitImport;
    let announcedReady = false;
    let surface = 'cpu';
    const channel = mailbox({
        post: message => scope.postMessage(message),
        incoming: validInput,
        outgoing: validOutput,
        canReceive: () => phase === 'running' && typeof callback === 'function',
        coalesce: coalesceOutput,
        receive(event) {
            switch (event.type) {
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
        permitImport?.();
        permitImport = undefined;
        channel.stop();
        scope.removeEventListener('message', onMessage);
        scope.removeEventListener('messageerror', onMessageError);
        scope.removeEventListener('unhandledrejection', onRejection);
        if (context) {
            for (const port of Object.values(context.ports)) port.close();
            if (scope.__runeWorker === context) delete scope.__runeWorker;
        }
        callback = undefined;
    }

    function fail(error) {
        if (phase === 'stopped') return;
        stop();
        scope.postMessage({ kind: 'failure', message: errorMessage(error) });
        scope.close?.();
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
            const { cpu, gpu, size, visible, focused, dark, startupData, startExport } = message;
            const ports = Object.freeze(Object.assign(Object.create(null), message.ports));
            context = { cpu, gpu, ...size, visible, focused, dark, startupData, ports, send };
            Object.defineProperty(context, 'event', {
                enumerable: true,
                get: () => callback,
                set: value => {
                    if (value != null && typeof value !== 'function') throw new TypeError('Expected a Rune worker event callback');
                    callback = value;
                    queueMicrotask(channel.resume);
                },
            });
            scope.__runeWorker = context;

            for (const url of message.preStart) {
                await load(url);
                if (phase === 'stopped') return;
            }
            phase = 'app-permission';
            await new Promise(resolve => {
                permitImport = resolve;
                scope.postMessage({ kind: 'startingApp' });
            });
            if (phase === 'stopped') return;
            const app = await load(message.appUrl);
            if (phase === 'stopped') return;
            if (typeof app.default !== 'function') throw new TypeError('Rune worker app must export a wasm-bindgen initializer');
            if (message.wasmUrl === null) await app.default();
            else await app.default({ module_or_path: message.wasmUrl });
            if (phase === 'stopped') return;
            if (startExport !== null) {
                if (!Object.hasOwn(app, startExport) || typeof app[startExport] !== 'function') {
                    throw new TypeError(`Rune worker app must export a function named ${startExport}`);
                }
                await app[startExport]();
                if (phase === 'stopped') return;
            }
            phase = 'running';
            if (announcedReady) channel.send({ type: 'ready', value: null });
            channel.resume();
        } catch (error) {
            fail(error);
        }
    }

    function onMessage({ data }) {
        if (control(data, 'shutdown')) {
            try {
                callback?.({ type: 'shutdown' });
            } catch {
                // The document has already begun unmounting.
            } finally {
                stop();
                scope.postMessage({ kind: 'stopped' });
                scope.close?.();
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

    scope.addEventListener('message', onMessage);
    scope.addEventListener('messageerror', onMessageError);
    scope.addEventListener('unhandledrejection', onRejection);
}

if (typeof DedicatedWorkerGlobalScope === 'function' && globalThis instanceof DedicatedWorkerGlobalScope) {
    installWorker(globalThis);
}
