import { mountWorkerA11y } from '../bridge.js';

const MAX_CHUNK = 32 * 1024;
const MAX_PATCH = 4 * 1024 * 1024;
// A UTF-8 chunk may back up by three bytes to keep its final code point intact.
const MAX_CHUNKS = Math.ceil(MAX_PATCH / (MAX_CHUNK - 3));
const MAX_VALUE = 65_536;
const kinds = new Set(['group', 'heading', 'button', 'link', 'image', 'progressbar', 'text', 'scroll_x', 'textbox']);
const tags = new Set([
    'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'figure', 'footer', 'header',
    'input', 'li', 'main', 'nav', 'ol', 'section', 'textarea', 'ul',
]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value, limit) => typeof value === 'string' && value.length <= limit;
const key = value => string(value, MAX_CHUNK) && value.length > 0;
const fields = (value, ...names) => record(value) && Object.keys(value).length === names.length
    && names.every(name => Object.hasOwn(value, name));

export function validRequest(value) {
    return fields(value, 'text', 'last') && string(value.text, MAX_CHUNK)
        && value.text.length > 0 && typeof value.last === 'boolean';
}

export function validResponse(value) {
    if (!record(value)) return false;
    if (value.kind === 'ack') return fields(value, 'kind');
    if (value.kind === 'key') {
        const flags = ['shift', 'ctrl', 'alt', 'meta', 'repeat'];
        return fields(value, 'kind', 'key', 'code', ...flags)
            && string(value.key, 256) && string(value.code, 256)
            && flags.every(name => typeof value[name] === 'boolean');
    }
    if (value.kind === 'secure') return fields(value, 'kind', 'key', 'text')
        && key(value.key) && string(value.text, MAX_VALUE);
    if (value.kind === 'field_blur') return fields(value, 'kind', 'key') && key(value.key);
    if (!key(value.path)) return false;
    switch (value.kind) {
        case 'a11y_press': return fields(value, 'kind', 'path');
        case 'a11y_link': return fields(value, 'kind', 'path', 'link')
            && Number.isSafeInteger(value.link) && value.link >= 0;
        case 'a11y_custom': return fields(value, 'kind', 'path', 'id') && key(value.id);
        case 'a11y_value': return fields(value, 'kind', 'path', 'text') && string(value.text, MAX_VALUE);
        default: return false;
    }
}

function validPatch(value) {
    if (Array.isArray(value)) return value.length === 0;
    const keys = list => Array.isArray(list) && list.every(item => typeof item === 'string');
    return record(value) && value.p === 1
        && (value.u === undefined || (Array.isArray(value.u) && value.u.every(item =>
            record(item) && kinds.has(item.k) && typeof item.p === 'string'
            && Array.isArray(item.r) && item.r.length === 4 && item.r.every(Number.isFinite)
            && (item.g === undefined || tags.has(item.g))
            && (item.k !== 'heading' || item.l === undefined
                || (Number.isInteger(item.l) && item.l >= 1 && item.l <= 6)))))
        && (value.d === undefined || keys(value.d))
        && (value.m === undefined || keys(value.m))
        && (value.o === undefined || (record(value.o) && Object.values(value.o).every(keys)));
}

export function mount(root, send) {
    let chunks = [];
    let length = 0;
    let disposed = false;
    const mirror = mountWorkerA11y(root, action => {
        if (!disposed && validResponse(action)) send(action);
    });
    return {
        receive(value) {
            if (disposed) return;
            if (!validRequest(value) || chunks.length >= MAX_CHUNKS || length + value.text.length > MAX_PATCH) {
                throw new Error('Invalid Rune worker accessibility chunk');
            }
            chunks.push(value.text);
            length += value.text.length;
            if (value.last) {
                const payload = JSON.parse(chunks.join(''));
                chunks = [];
                length = 0;
                // The worker emits keyed patches and uses an empty snapshot to clear.
                if (!validPatch(payload)) {
                    throw new Error('Invalid Rune worker accessibility patch');
                }
                mirror.receive(payload);
            }
            send({ kind: 'ack' });
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            chunks = [];
            mirror.dispose();
        },
    };
}
