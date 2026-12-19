// Device-free WASM test. Run in the generated demo directory with @napi-rs/canvas installed.
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { Canvas, ImageData } from '@napi-rs/canvas';

const cpu = new Canvas(1, 1);
const messages = [];
let frames = 0;
let callback;
Object.assign(globalThis, {
    async fetch(url) {
        const font = new URL(url);
        assert.equal(font.protocol, 'file:');
        assert.match(font.pathname, /\/Inter-(Regular|Medium|SemiBold)\.ttf$/);
        return new Response(await readFile(font));
    },
    OffscreenCanvas: Canvas,
    OffscreenCanvasRenderingContext2D: cpu.getContext('2d').constructor,
    ImageData,
    RUNE_CPU_FIRST: 'only',
    runeStress() { frames++; },
    requestAnimationFrame(fn) {
        assert.equal(callback, undefined, 'duplicate frame request');
        callback = fn;
        return 1;
    },
    __runeWorker: {
        cpu, gpu: new Canvas(1, 1), width: 600, height: 760, scale: 1,
        visible: true, focused: true, dark: false,
        send(type, value) { messages.push({type, value}); },
    },
});
const { default: init } = await import('./web_hello.js');
await init({ module_or_path: await readFile(new URL('./web_hello_bg.wasm', import.meta.url)) });
async function settle() {
    for (let i = 0; i < 150; i++) {
        await new Promise(resolve => setTimeout(resolve, 16));
        if (!callback) return;
        const frame = callback;
        callback = undefined;
        frame(performance.now());
    }
    assert.fail('idle application kept requesting frames');
}
await settle();
assert.equal(messages.filter(m => m.type === 'ready').length, 1, JSON.stringify(messages));
assert.ok(frames > 0);
assert.equal(cpu.width, 600);
const pixels = cpu.getContext('2d').getImageData(0, 0, 600, 760).data;
assert.ok(new Set(new Uint32Array(pixels.buffer)).size > 10, 'expected a painted chat view');
const before = frames;
__runeWorker.event({type: 'resize', width: 900, height: 1140, scale: 1.5});
await settle();
assert.equal(cpu.width, 900);
assert.equal(cpu.height, 1140);
assert.ok(frames > before);
const event = value => __runeWorker.event(value);
const pointer = {pointerType: 'mouse', pointerId: 1, isPrimary: true, x: 90, y: 674, button: 0};
event({...pointer, type: 'pointermove'});
event({...pointer, type: 'pointerdown', buttons: 1});
event({...pointer, type: 'pointerup', buttons: 0});
await settle();
assert.ok(messages.some(m => m.type === 'textInput' && m.value), JSON.stringify(messages));
event({type: 'compositionstart', text: ''});
event({type: 'compositionupdate', text: 'に'});
event({type: 'compositionend', text: '日'});
await settle();
for (const type of ['keydown', 'keyup']) {
    event({type, key: 'Enter', code: 'Enter', textInput: true});
}
await settle();
assert.equal(globalThis.__runeFramesDrawn.messages, 25);
event({type: 'shutdown'});
console.log('Worker CPU smoke passed', {frames, messages});
