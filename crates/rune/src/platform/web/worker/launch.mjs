import { launchRuneWorker } from './host.mjs';

/**
 * @param {{mode?: 'auto'|'worker'|'main', main?: Function} & Parameters<typeof launchRuneWorker>[0]} options
 * main({container, error?}) starts on a fresh canvas and may return a disposer.
 * Allocate new ports in main because an attempted transfer may have consumed them.
 */
export function launchRune({mode = 'auto', main, ...options}) {
    if (!['main', 'worker', 'auto'].includes(mode)) throw new TypeError('Invalid Rune backend');
    if (mode !== 'worker' && typeof main !== 'function') throw new TypeError('Missing Rune main entry');
    if (mode !== 'main') {
        return launchRuneWorker({...options, fallback: mode === 'auto' ? main : undefined});
    }
    let stopped = false;
    let dispose;
    const ready = Promise.resolve().then(async () => {
        if (!stopped) dispose = await main({container: options.container});
        if (stopped) {
            dispose?.();
            throw new DOMException('Rune main host was shut down', 'AbortError');
        }
        return 'main';
    });
    return {ready, shutdown() {
        if (stopped) return;
        stopped = true;
        dispose?.();
    }};
}
