import { readClipboard, writeClipboard } from '../platform.js';
import { clipboardFiles, findClipboardImageFile } from '../bridge.js';

const MAX_IMAGE = 32 * 1024 * 1024;
const MAX_STRING = 16 * 1024 * 1024;
const string = value => typeof value === 'string' && value.length <= MAX_STRING;
const id = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const png = value => value === undefined || (value instanceof Uint8Array && value.byteLength <= MAX_IMAGE);
const file = value => typeof File === 'function' && value instanceof File;
const native = value => value === undefined || id(value);

export function validRequest(value) {
    switch (value?.kind) {
        case 'read': return id(value.id) && typeof value.rich === 'boolean'
            && typeof value.image === 'boolean' && id(value.max) && value.max <= MAX_IMAGE;
        case 'write': return id(value.id) && string(value.text) && string(value.html) && png(value.png) && native(value.native);
        case 'cancel': return id(value.native);
        default: return false;
    }
}

export function validResponse(value) {
    switch (value?.kind) {
        case 'paste': return string(value.text) && string(value.html)
            && Array.isArray(value.files) && value.files.length <= 32 && value.files.every(file)
            && (value.image === undefined || file(value.image));
        case 'copy':
        case 'cut': return native(value.native);
        case 'result': {
            if (!id(value.id)) return false;
            if (value.error !== undefined) return string(value.error) && value.data === undefined;
            const data = value.data;
            return data === undefined || (data !== null && typeof data === 'object'
                && (data.text === undefined || string(data.text))
                && (data.html === undefined || string(data.html)) && png(data.png));
        }
        default: return false;
    }
}

export function mount(root, send) {
    const window = root.ownerDocument.defaultView;
    const copies = new Map();
    let sequence = 0;
    let active = true;
    const scoped = event => !event.defaultPrevented && root.contains(event.target)
        && !event.target?.hasAttribute?.('data-rune-clipboard');

    const paste = event => {
        if (!scoped(event) || !event.clipboardData) return;
        event.preventDefault();
        const data = event.clipboardData;
        const payload = {
            kind: 'paste',
            text: data.getData('text/plain'),
            html: data.getData('text/html'),
            files: clipboardFiles(data).slice(0, 32),
            image: findClipboardImageFile(data.items, data.files),
        };
        if (validResponse(payload)) send(payload);
    };

    // Safari requires clipboard.write inside the native clipboard event. Start the write there
    // and supply the selected forms once the worker has handled the command.
    const copy = event => {
        if (!scoped(event)) return;
        event.preventDefault();
        const payload = { kind: event.type };
        const clipboard = window.navigator.clipboard;
        const Item = window.ClipboardItem;
        if (clipboard?.write && Item && copies.size < 8) {
            let resolve, reject;
            const content = new Promise((ok, fail) => { resolve = ok; reject = fail; });
            const forms = {};
            for (const [mime, key] of [['text/plain', 'text'], ['text/html', 'html']]) {
                forms[mime] = content.then(value => new Blob([value[key]], { type: mime }));
                forms[mime].catch(() => {});
            }
            try {
                const done = Promise.resolve(clipboard.write([new Item(forms)]));
                done.catch(() => {});
                const native = sequence = (sequence + 1) >>> 0;
                const finish = value => {
                    copies.delete(native);
                    clearTimeout(timer);
                    if (value) resolve(value);
                    else reject(new Error('Clipboard command cancelled'));
                };
                const timer = setTimeout(() => finish(), 5000);
                copies.set(native, { done, finish });
                payload.native = native;
            } catch (error) {
                reject(error);
            }
        }
        send(payload);
    };

    root.addEventListener('paste', paste);
    root.addEventListener('copy', copy);
    root.addEventListener('cut', copy);

    return {
        async receive(value) {
            if (!active || !validRequest(value)) return;
            const reservation = copies.get(value.native);
            if (value.kind === 'cancel') {
                reservation?.finish();
                return;
            }
            const result = { kind: 'result', id: value.id };
            try {
                if (value.kind === 'read') {
                    result.data = await readClipboard(value.rich, value.image, value.max);
                    if (!validResponse(result)) throw new RangeError('Clipboard content exceeds worker limits');
                } else {
                    if (reservation && !value.png?.length) {
                        reservation.finish(value);
                        try {
                            await reservation.done;
                            if (active) send(result);
                            return;
                        } catch {
                            if (!active) return;
                        }
                    } else {
                        reservation?.finish();
                    }
                    await writeClipboard(value.text, value.html, value.png);
                }
            } catch (error) {
                delete result.data;
                result.error = String(error?.message ?? error).slice(0, MAX_STRING);
            }
            if (active) send(result);
        },
        dispose() {
            if (!active) return;
            active = false;
            root.removeEventListener('paste', paste);
            root.removeEventListener('copy', copy);
            root.removeEventListener('cut', copy);
            for (const reservation of copies.values()) reservation.finish();
        },
    };
}
