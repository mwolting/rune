import {
    MAX_DROP_FILES, claimPickedFile, offerPickedFiles, openFilePicker, pickedFile,
    releasePickedFile, settlePickedFiles, writePickedFile,
} from '../bridge.js';

const string = (value, limit = 65_536) => typeof value === 'string' && value.length <= limit;
const id = value => Number.isSafeInteger(value) && value > 0;
const fileId = value => id(value) && value <= 0xffff_ffff;
const bool = value => typeof value === 'boolean';
const allowed = new Set(['none', 'copy', 'move', 'link', 'copyMove', 'copyLink', 'linkMove', 'all', 'uninitialized']);
const effects = new Set(['none', 'copy', 'move', 'link']);
const objects = (value, count, check) => Array.isArray(value) && value.length <= count
    && Array.from(value).every(check);
const shape = (value, ...keys) => value && typeof value === 'object'
    && Object.keys(value).length === keys.length + 1
    && Object.hasOwn(value, 'kind') && keys.every(key => Object.hasOwn(value, key));

export function validRequest(value) {
    switch (value?.kind) {
        case 'pick':
            if (!shape(value, 'id', 'mode', 'multiple', 'filters', 'name', 'title')
                || !id(value.id) || !['open', 'save'].includes(value.mode) || !bool(value.multiple)
                || !string(value.filters) || !string(value.name, 4096) || !string(value.title, 4096)) return false;
            try {
                return objects(JSON.parse(value.filters), 256, filter => filter && string(filter.name, 4096)
                    && objects(filter.extensions, 256, ext => string(ext, 4096)));
            } catch {
                return false;
            }
        case 'effect':
            return !!shape(value, 'drag', 'effect') && id(value.drag) && effects.has(value.effect);
        case 'write':
            return !!shape(value, 'id', 'request', 'bytes') && fileId(value.id)
                && id(value.request) && value.bytes instanceof Uint8Array;
        case 'release':
            return !!shape(value, 'id') && fileId(value.id);
        default: return false;
    }
}

function validFile(value, save) {
    if (!value || typeof value !== 'object' || !fileId(value.id) || !string(value.name, 4096)) return false;
    if (save && Object.keys(value).length === 2) return true;
    if (save && Object.keys(value).length === 3 && Object.hasOwn(value, 'handle')) {
        return typeof FileSystemFileHandle === 'function' && value.handle instanceof FileSystemFileHandle;
    }
    return Object.keys(value).length === 5 && typeof File === 'function' && value.file instanceof File
        && string(value.type, 4096) && Number.isSafeInteger(value.size) && value.size >= 0;
}

const dragKeys = ['drag', 'x', 'y', 'shift', 'ctrl', 'alt', 'meta', 'allowed'];
const coordinate = value => Number.isFinite(value) && Math.abs(value) <= 10_000_000;
const drag = value => id(value.drag) && coordinate(value.x) && coordinate(value.y)
    && bool(value.shift) && bool(value.ctrl) && bool(value.alt) && bool(value.meta) && allowed.has(value.allowed);

export function validResponse(value) {
    switch (value?.kind) {
        case 'file_dialog':
            return id(value.id) && (
                (shape(value, 'id', 'cancel') && value.cancel === true)
                || (shape(value, 'id', 'error') && string(value.error, 4096))
                || (shape(value, 'id', 'files') && objects(value.files, MAX_DROP_FILES, file => validFile(file, true))));
        case 'written':
            return id(value.id) && (!!shape(value, 'id') || (!!shape(value, 'id', 'error') && string(value.error, 4096)));
        case 'file_drag_over':
        case 'text_drag_over':
            return !!shape(value, ...dragKeys) && drag(value);
        case 'file_drag_leave':
            return !!shape(value);
        case 'file_drop':
            return !!shape(value, ...dragKeys, 'files') && drag(value)
                && objects(value.files, MAX_DROP_FILES, file => validFile(file, false)) && value.files.length > 0;
        case 'text_drop':
            return !!shape(value, ...dragKeys, 'text') && drag(value) && string(value.text) && value.text.length > 0;
        default: return false;
    }
}

export function mount(root, send) {
    const document = root.ownerDocument;
    const window = document.defaultView;
    const cleanup = [];
    const saves = new Set();
    let dragId = 0;
    let hover;
    let prompt;
    const bridge = {
        disposed: false,
        send(event, settle) {
            try {
                if (event.files) {
                    const response = { ...event, files: fileOffers(event.files, true) };
                    if (!publish(response)) {
                        for (const file of response.files) release(file.id);
                        publish({ kind: 'file_dialog', id: event.id, error: 'Invalid browser file selection' });
                    }
                } else {
                    publish(event.error ? { ...event, error: event.error.slice(0, 4096) } : event);
                }
            } finally {
                settle?.();
            }
        },
    };

    function publish(value) {
        if (bridge.disposed || !validResponse(value)) return false;
        return send(value) !== false;
    }

    function fileOffers(entries, acceptSave) {
        return entries.slice(0, MAX_DROP_FILES).flatMap(({ id, name }) => {
            const file = pickedFile(id);
            if (typeof File === 'function' && file instanceof File) {
                return [{ id, name, file, type: file.type, size: file.size }];
            }
            if (!acceptSave || !claimPickedFile(id)) return [];
            saves.add(id);
            return [typeof FileSystemFileHandle === 'function' && file instanceof FileSystemFileHandle
                ? { id, name, handle: file } : { id, name }];
        });
    }

    function release(id) {
        if (saves.delete(id)) releasePickedFile(id);
    }

    function dismissPrompt() {
        if (!prompt) return;
        const restore = prompt.contains(document.activeElement);
        prompt.remove();
        prompt = undefined;
        if (restore) root.focus({ preventScroll: true });
    }

    function pick(request) {
        dismissPrompt();
        const open = () => {
            dismissPrompt();
            openFilePicker(bridge, request.id, request.mode, request.multiple,
                request.filters, request.name, request.title);
        };
        // A message from the worker may outlive the initiating gesture. A dedicated
        // button supplies a fresh activation without consuming an unrelated app gesture.
        if (window.navigator?.userActivation?.isActive) {
            open();
            return;
        }
        prompt = document.createElement('div');
        const proceed = document.createElement('button');
        const cancel = document.createElement('button');
        proceed.type = cancel.type = 'button';
        proceed.textContent = request.title.trim() || (request.mode === 'save' ? 'Save file' : 'Choose files');
        cancel.textContent = 'Cancel';
        prompt.setAttribute('role', 'group');
        prompt.setAttribute('aria-label', 'File picker');
        Object.assign(prompt.style, {
            position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
            zIndex: '2147483647', padding: '12px', background: 'Canvas', color: 'CanvasText',
        });
        // The worker input listener prevents default pointer focus and forwards keys.
        // Keep the picker controls out of that event path.
        for (const type of ['pointerdown', 'pointerup', 'keydown', 'keyup']) {
            prompt.addEventListener(type, event => event.stopPropagation());
        }
        proceed.addEventListener('click', event => { if (event.isTrusted) open(); });
        cancel.addEventListener('click', () => {
            dismissPrompt();
            publish({ kind: 'file_dialog', id: request.id, cancel: true });
        });
        prompt.append(proceed, cancel);
        root.append(prompt);
        proceed.focus({ preventScroll: true });
    }

    function receive(value) {
        if (bridge.disposed || !validRequest(value)) return;
        switch (value.kind) {
            case 'pick': pick(value); break;
            case 'effect':
                if (hover?.id === value.drag) hover.effect = value.effect;
                break;
            case 'release': release(value.id); break;
            case 'write': {
                const reply = { kind: 'written', id: value.request };
                const operation = saves.has(value.id) ? writePickedFile(value.id, value.bytes)
                    : Promise.reject(new Error('Browser save handle is no longer available'));
                operation.then(() => publish(reply), error => publish({
                    ...reply, error: String(error?.message ?? error).slice(0, 4096),
                }));
                break;
            }
        }
    }

    function listen(type, fn) {
        root.addEventListener(type, fn);
        cleanup.push(() => root.removeEventListener(type, fn));
    }
    function source(data) {
        const types = Array.from(data?.types ?? []);
        if (data?.files?.length || types.includes('Files')) return 'file';
        if (types.includes('text/plain')) return 'text';
        return undefined;
    }
    function metadata(event, drag) {
        const rect = root.getBoundingClientRect();
        const effect = event.dataTransfer.effectAllowed;
        return {
            drag, x: event.clientX - rect.left, y: event.clientY - rect.top,
            shift: !!event.shiftKey, ctrl: !!event.ctrlKey, alt: !!event.altKey, meta: !!event.metaKey,
            allowed: allowed.has(effect) ? effect : 'all',
        };
    }
    function over(event) {
        const mode = source(event.dataTransfer);
        if (!mode) return;
        if (mode !== hover?.mode) hover = { mode, id: ++dragId, effect: 'copy' };
        event.preventDefault();
        event.dataTransfer.dropEffect = hover.effect;
        publish({ kind: `${mode}_drag_over`, ...metadata(event, hover.id) });
    }
    function leave() {
        if (!hover) return;
        hover = undefined;
        publish({ kind: 'file_drag_leave' });
    }
    listen('dragenter', over);
    listen('dragover', over);
    listen('dragleave', event => {
        if (!event.relatedTarget || !root.contains(event.relatedTarget)) leave();
    });
    listen('drop', event => {
        const data = event.dataTransfer;
        const mode = source(data);
        if (!mode) { leave(); return; }
        event.preventDefault();
        const meta = metadata(event, hover?.id ?? ++dragId);
        let sent = false;
        if (mode === 'file') {
            const entries = Array.from(data.files ?? []).slice(0, MAX_DROP_FILES)
                .map(file => ({ kind: 'read', file, name: file.name }));
            const offers = offerPickedFiles(entries);
            try {
                sent = publish({ kind: 'file_drop', files: fileOffers(offers, false), ...meta });
            } finally {
                settlePickedFiles(offers);
            }
        } else {
            sent = publish({ kind: 'text_drop', text: data.getData('text/plain'), ...meta });
        }
        if (sent) hover = undefined;
        else leave();
    });

    return {
        receive,
        dispose() {
            bridge.disposed = true;
            dismissPrompt();
            bridge.cancelFilePicker?.();
            for (const id of saves) release(id);
            for (const remove of cleanup) remove();
        },
    };
}
