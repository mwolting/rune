import assert from 'node:assert/strict';
import test from 'node:test';
import {scheduler} from './scheduler.js';

function setup(visible) {
    const queue = new Map();
    const enqueue = kind => (callback, delay) => {
        queue.set(callback, {kind, delay});
        return callback;
    };
    const clock = {
        requestAnimationFrame: enqueue('raf'),
        cancelAnimationFrame: id => queue.delete(id),
        setTimeout: enqueue('timer'),
        clearTimeout: id => queue.delete(id),
    };
    const frames = [];
    const loop = scheduler(clock, () => frames.push(visible), () => visible);
    return {
        loop, frames,
        show(value) { visible = value; loop.wake(); },
        next(kind, delay) {
            assert.equal(queue.size, 1);
            const [[run, item]] = queue;
            assert.deepEqual(item, {kind, delay});
            queue.delete(run);
            run();
        },
        idle() { assert.equal(queue.size, 0); },
    };
}

test('hiding preempts suspended rAF and runs only requested background work', () => {
    const s = setup(true);
    s.loop.wake();
    s.show(false);
    s.loop.wake();
    s.next('timer', 0);
    s.idle();
    s.loop.sleepUntil(125);
    s.next('timer', 125);
    s.next('timer', 0);
    s.idle();
    assert.deepEqual(s.frames, [false, false]);
});

test('hidden startup can paint and reveal replaces a covered wake with one rAF', () => {
    const s = setup(false);
    s.loop.wake();
    s.next('timer', 0);
    s.loop.wake();
    s.show(true);
    s.loop.sleepUntil(100);
    s.next('raf');
    s.idle();
    assert.deepEqual(s.frames, [false, true]);
});
