import { launchRuneWorker } from './host.mjs';
import { MAX_IMPORTS, validStartExport } from './protocol.mjs';
import { initialize } from './startup.mjs';

function mainSession(mount, container, onError) {
    let stopped = false;
    let dispose;
    const ready = Promise.resolve().then(async () => {
        if (!stopped) dispose = await mount({container}, () => stopped);
        if (stopped) {
            dispose?.();
            throw new DOMException('Rune main host was shut down', 'AbortError');
        }
        return 'main';
    }).catch(error => {
        if (!stopped) onError?.(error);
        throw error;
    });
    return {ready, shutdown() {
        if (stopped) return;
        stopped = true;
        dispose?.();
    }};
}

// The build binds both URLs relative to rune.js, even on nested document routes.
export function createLauncher(appUrl, wasmUrl, assets = {}) {
    const loaders = Object.fromEntries(Object.entries(assets).map(([key, url]) => [key, new URL(url, appUrl).href]));
    return function launch({
        backend = 'auto', container = globalThis.document?.body,
        imports = [], start = null, main, onError, ...options
    } = {}) {
        if (!['main', 'worker', 'auto'].includes(backend)) throw new TypeError('Invalid Rune backend');
        if (!validStartExport(start)) throw new TypeError('Invalid Rune start export');
        if (main !== undefined && typeof main !== 'function') throw new TypeError('Expected a main entry');
        if (!Array.isArray(imports) || imports.length > MAX_IMPORTS) throw new TypeError('Invalid Rune imports');
        const preStart = imports.map(url => new URL(url, container.ownerDocument.baseURI).href);
        const mount = main ? context => main(context) : (async (_, stopped = () => false) => {
            for (const url of preStart) {
                await import(url);
                if (stopped()) return;
            }
            await initialize({appUrl, wasmUrl, loaders, startExport: start}, url => import(url), stopped);
        });
        if (backend === 'main') return mainSession(mount, container, onError);
        return launchRuneWorker({
            ...options, container, appUrl, wasmUrl, loaders, preStart, startExport: start, onError,
            fallback: backend === 'auto' ? mount : undefined,
        });
    };
}
