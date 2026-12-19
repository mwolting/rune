import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, validRequest, validResponse } from './files.mjs';
import {
    adoptWorkerFiles, claimPickedFile, readPickedFileRange, releasePickedFile, settlePickedFiles,
    settleWorkerWrite, writePickedFile,
} from '../bridge.js';

function setup(active = false, copy = structuredClone) {
    class Element {
        constructor() { this.style = {}; this.children = []; this.events = new Map(); }
        addEventListener(type, fn) { this.events.set(type, fn); }
        removeEventListener(type, fn) { if (this.events.get(type) === fn) this.events.delete(type); }
        fire(type, event) { this.events.get(type)?.(event); }
        setAttribute() {}
        focus() { document.activeElement = this; }
        contains(node) { return this === node || this.children.some(child => child.contains(node)); }
        append(...nodes) {
            for (const node of nodes) node.parent = this;
            this.children.push(...nodes);
        }
        remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
        getBoundingClientRect() { return { left: 10, top: 20 }; }
    }
    const document = {
        defaultView: { navigator: { userActivation: { isActive: active } } },
        createElement: () => new Element(),
    };
    const root = new Element();
    root.ownerDocument = document;
    const messages = [];
    const files = mount(root, value => messages.push(copy(value)));
    return { root, messages, files };
}

const save = { kind: 'pick', id: 1, mode: 'save', multiple: false, filters: '[]', name: 'data.txt', title: '' };

test('picker requires a trusted click when activation has expired, and Cancel answers the request', () => {
    const { root, files, messages } = setup();
    files.receive(save);
    const [proceed, cancel] = root.children[0].children;
    proceed.fire('click', { isTrusted: false });
    assert.equal(messages.length, 0);
    cancel.fire('click');
    assert.deepEqual(messages, [{ kind: 'file_dialog', id: 1, cancel: true }]);
    assert.equal(root.children.length, 0);
    files.receive(save);
    files.dispose();
    assert.equal(root.children.length, 0);
    assert.equal(root.events.size, 0);
});

test('save writes and release travel through the document bridge', async () => {
    const { files, messages } = setup(true);
    const writes = [];
    const previousPicker = globalThis.showSaveFilePicker;
    const previousWorker = globalThis.__runeWorker;
    globalThis.showSaveFilePicker = async () => ({
        name: 'data.txt',
        createWritable: async () => ({
            write: async bytes => writes.push([...bytes]),
            close: async () => {},
        }),
    });
    let pending;
    globalThis.__runeWorker = {
        send(type, value) {
            assert.equal(type, 'files');
            pending = value;
            files.receive(value);
            return true;
        },
    };
    try {
        files.receive(save);
        await Promise.resolve();
        const answer = messages.shift();
        assert.equal(answer.kind, 'file_dialog');
        const [{ id }] = adoptWorkerFiles(answer.files, globalThis.__runeWorker);
        globalThis.__runeWorker = {send() { assert.fail('write escaped its owning island'); }};
        assert.equal(claimPickedFile(id), true);
        const write = writePickedFile(id, new Uint8Array([1, 2]));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(messages[0], { kind: 'written', id: pending.request });
        settleWorkerWrite(messages[0]);
        await write;
        assert.deepEqual(writes, [[1, 2]]);
        releasePickedFile(id);
        assert.deepEqual(pending, { kind: 'release', id: answer.files[0].id });
    } finally {
        files.dispose();
        globalThis.showSaveFilePicker = previousPicker;
        globalThis.__runeWorker = previousWorker;
    }
});

test('file and text drags produce local coordinates and clone readable file payloads', async () => {
    const { root, files, messages } = setup(false, value => value);
    const file = new File(['hello'], 'data.txt', { type: 'text/plain' });
    // Browser structured clone preserves File metadata. Node historically clones File as
    // Blob, so capture the original event for the worker registry interoperability check.
    const dataTransfer = { types: ['Files'], files: [file], effectAllowed: 'copy' };
    const event = { clientX: 14, clientY: 26, dataTransfer, preventDefault() {} };
    root.fire('dragover', event);
    const hover = messages.at(-1);
    assert.equal(hover.kind, 'file_drag_over');
    assert.deepEqual([hover.x, hover.y], [4, 6]);
    files.receive({ kind: 'effect', drag: hover.drag, effect: 'move' });
    root.fire('dragover', event);
    assert.equal(dataTransfer.dropEffect, 'move');
    root.fire('drop', event);
    const dropped = messages.at(-1);
    assert.equal(dropped.kind, 'file_drop');
    const adopted = adoptWorkerFiles(dropped.files);
    const [{ id }] = adopted;
    assert.equal(claimPickedFile(id), true);
    settlePickedFiles(adopted);
    assert.deepEqual(await readPickedFileRange(id, 1, 4), new Uint8Array([101, 108, 108]));
    releasePickedFile(id);
    event.dataTransfer = { types: ['text/plain'], getData: () => 'text' };
    root.fire('dragover', event);
    root.fire('drop', event);
    assert.equal(messages.at(-1).kind, 'text_drop');
    assert.equal(messages.at(-1).text, 'text');
    files.dispose();
});

test('file message validation rejects malformed payloads', () => {
    assert.equal(validRequest(save), true);
    assert.equal(validRequest({ ...save, filters: '[null]' }), false);
    assert.equal(validRequest({ ...save, extra: true }), false);
    assert.equal(validResponse({ kind: 'file_dialog', id: 1, files: [{}] }), false);
    assert.equal(validResponse({ kind: 'file_dialog', id: 1, cancel: false }), false);
});
