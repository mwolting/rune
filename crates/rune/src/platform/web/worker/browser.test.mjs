import test from 'node:test';
import assert from 'node:assert/strict';
import { currentUrl, fetchBytes, openLink, pushUrl, replaceUrl, resolveLink, historyBack } from '../platform.js';

test('worker asset and navigation URLs resolve against the document, not the bootstrap module', async t => {
    const commands = [];
    globalThis.location = new URL('https://example.test/snippets/bootstrap.mjs');
    globalThis.__runeWorker = {
        href: 'https://example.test/pages/chat',
        base: 'https://example.test/assets/',
        send(type, command) {
            assert.equal(type, 'browser');
            commands.push(command);
            return true;
        },
    };
    t.after(() => {
        delete globalThis.location;
        delete globalThis.__runeWorker;
    });
    t.mock.method(globalThis, 'fetch', async url => {
        assert.equal(String(url), 'https://example.test/assets/font.ttf');
        return new Response(new Uint8Array([1, 2]));
    });
    assert.deepEqual(await fetchBytes('font.ttf'), new Uint8Array([1, 2]));
    assert.equal(currentUrl(), 'https://example.test/pages/chat');
    assert.deepEqual(resolveLink('info'), ['https://example.test/assets/info', true]);
    assert.throws(() => openLink('javascript:void(0)'));
    assert.throws(() => pushUrl('https://another.test/'));
    assert.equal(pushUrl('messages'), 'https://example.test/pages/messages');
    assert.equal(replaceUrl('#last'), 'https://example.test/pages/messages#last');
    historyBack();
    assert.deepEqual(commands.map(c => c.kind), ['push', 'replace', 'back']);
});
