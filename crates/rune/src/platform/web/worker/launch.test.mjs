import {test} from 'node:test';
import assert from 'node:assert/strict';
import {launchRune} from './launch.mjs';
import {scheduler} from './scheduler.js';

test('main entry can be cancelled before it starts', async () => {
    let calls = 0;
    const session = launchRune({mode: 'main', main() { calls++; }});
    session.shutdown();
    await assert.rejects(session.ready, {name: 'AbortError'});
    assert.equal(calls, 0);
});

test('shutdown during main initialization disposes the late result exactly once', async () => {
    let resolve, disposed = 0;
    const session = launchRune({
        mode: 'main',
        main: () => new Promise(done => { resolve = done; }),
    });
    await Promise.resolve();
    session.shutdown();
    resolve(() => { disposed++; });
    await assert.rejects(session.ready, {name: 'AbortError'});
    session.shutdown();
    assert.equal(disposed, 1);
});

test('main entry starts and disposes once', async () => {
    let disposed = 0;
    const session = launchRune({mode: 'main', main: () => () => { disposed++; }});
    assert.equal(await session.ready, 'main');
    session.shutdown();
    session.shutdown();
    assert.equal(disposed, 1);
});

for (const missing of [true, false]) {
    test('timer fallback when worker rAF ' + (missing ? 'is missing' : 'throws'), () => {
        let frames = 0;
        const timers = new Map();
        const clock = {
            setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
            clearTimeout(fn) { timers.delete(fn); },
        };
        if (!missing) clock.requestAnimationFrame = () => { throw new DOMException('', 'NotSupportedError'); };
        const loop = scheduler(clock, () => { frames++; });
        loop.sleepUntil(500);
        loop.wake();
        loop.wake();
        assert.deepEqual([...timers.values()], [16]);
        const [frame] = timers.keys();
        timers.delete(frame);
        frame();
        assert.equal(frames, 1);
        assert.equal(timers.size, 0);
    });
}
