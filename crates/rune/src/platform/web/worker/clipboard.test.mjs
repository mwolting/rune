import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, validRequest, validResponse } from './clipboard.mjs';

function host(clipboard = {}, ClipboardItem) {
    const listeners = new Map();
    const root = {
        ownerDocument: { defaultView: { navigator: { clipboard }, ClipboardItem } },
        contains: target => target === root,
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: type => listeners.delete(type),
    };
    const messages = [];
    const mounted = mount(root, message => messages.push(message));
    return {
        ...mounted,
        messages,
        emit(type, data) {
            let prevented = false;
            listeners.get(type)?.({
                type, target: root, clipboardData: data,
                preventDefault() { prevented = true; },
            });
            return prevented;
        },
    };
}

test('native paste forwards text, HTML, and lazy browser File objects', () => {
    const clipboard = host();
    const image = new File(['abc'], 'paste.png', { type: 'image/png' });
    assert.equal(clipboard.emit('paste', {
        getData: mime => mime === 'text/html' ? '<b>paste</b>' : 'paste',
        files: [image],
    }), true);
    assert.deepEqual(clipboard.messages, [{ kind: 'paste', text: 'paste', html: '<b>paste</b>', files: [image], image }]);
    assert(validResponse(clipboard.messages[0]));
    assert(!validResponse({ ...clipboard.messages[0], files: [{}] }));
    clipboard.dispose();
    assert.equal(clipboard.emit('paste'), false);
});

test('native copy and cut open the clipboard write before receiving worker content', async () => {
    const writes = [];
    class Item {
        constructor(forms) { this.forms = forms; }
    }
    const clipboard = host({
        async write([item]) {
            writes.push(item);
            await Promise.all(Object.values(item.forms));
        },
    }, Item);
    for (const [index, kind] of ['copy', 'cut'].entries()) {
        assert.equal(clipboard.emit(kind), true);
        assert.equal(writes.length, index + 1);
        const command = clipboard.messages.at(-1);
        assert.equal(command.kind, kind);
        await clipboard.receive({ kind: 'write', id: index, native: command.native, text: kind, html: `<b>${kind}</b>` });
        assert.equal(await (await writes[index].forms['text/html']).text(), `<b>${kind}</b>`);
        assert.deepEqual(clipboard.messages.at(-1), { kind: 'result', id: index });
    }
    clipboard.dispose();
});

test('cancel rejects a pending native write and denied reads return an error', async () => {
    let written;
    class Item {
        constructor(forms) { this.forms = forms; }
    }
    const clipboard = host({ write([item]) { return written = Promise.all(Object.values(item.forms)); } }, Item);
    clipboard.emit('copy');
    await clipboard.receive({ kind: 'cancel', native: clipboard.messages[0].native });
    await assert.rejects(written, /cancelled/);
    const previous = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
    Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: { readText: async () => { throw new Error('Permission denied'); } },
    });
    try {
        const request = { kind: 'read', id: 3, rich: false, image: false, max: 0 };
        assert(validRequest(request));
        await clipboard.receive(request);
        assert.deepEqual(clipboard.messages.at(-1), { kind: 'result', id: 3, error: 'Permission denied' });
    } finally {
        if (previous) Object.defineProperty(globalThis.navigator, 'clipboard', previous);
        else delete globalThis.navigator.clipboard;
        clipboard.dispose();
    }
});
