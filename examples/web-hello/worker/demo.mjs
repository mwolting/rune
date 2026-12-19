import { measure, now } from './metrics.mjs';
import { launchRune } from './launch.mjs';

const $ = id => document.getElementById(id);
const mode = new URLSearchParams(location.search).get('mode') ?? 'worker';
let start = now();
let port1, port2, session, backend;
let lastBeat = start, worst = 0, stall, waiting = false, sample, stallFrames;
const ms = n => Number.isFinite(n) ? n.toFixed(1) + ' ms' : '—';

setInterval(() => {
    const at = now();
    worst = Math.max(worst, at - lastBeat - 32);
    lastBeat = at;
    $('beat').style.transform = 'scaleX(' + (0.5 + 0.5 * Math.sin(at / 200)) + ')';
}, 32);

$('stall').onclick = () => {
    const from = now();
    while (now() - from < 250) {}
    stall = [from, now()];
    stallFrames = undefined;
};
function report({data}) {
    waiting = false;
    sample = data;
    if (stall && data.last >= stall[1]) {
        stallFrames = data.times.filter(t => t >= stall[0] && t <= stall[1]).length;
        stall = undefined;
    }
};
setInterval(() => {
    if (waiting !== true) {
        waiting = true;
        port1.postMessage({type: 'sample'});
    }
    $('stats').textContent = [
        'Worst heartbeat delay  ' + ms(worst),
        'First frame            ' + ms(sample?.first - start),
        'Frames produced        ' + (sample?.count ?? 0),
        'Max gap last sample    ' + ms(sample?.maxGap),
        'Input → next draw*     ' + ms(sample?.latency),
        'Draws in page stall    ' + (stallFrames ?? '—'),
        '', '* Approximate, includes port delay.',
    ].join('\n');
}, 250);

for (const type of ['pointerdown', 'keydown', 'wheel']) {
    document.querySelector('section').addEventListener(type, () => {
        if (!waiting) {
            port1.postMessage({type: 'input', at: now()});
            // Sample on the next timer turn so the input can reach Rune.
            waiting = 'input';
        }
    }, {capture: true, passive: true});
}

function connect() {
    port1?.close();
    ({port1, port2} = new MessageChannel());
    port1.onmessage = report;
    waiting = false;
}

async function startDemo() {
    $('restart').disabled = true;
    $('status').textContent = 'Starting…';
    sample = stall = stallFrames = undefined;
    worst = 0;
    start = now();
    connect();
    session = launchRune({
        container: document.querySelector('section'), mode,
        appUrl: './web_hello.js',
        preStart: [location.search.includes('fail=1') ? './missing.mjs' : './metrics.mjs'],
        ports: {metrics: port2},
        async main({container, error}) {
            if (error) connect();
            const canvas = document.createElement('canvas');
            canvas.id = 'rune';
            container.append(canvas);
            measure(port2);
            const app = await import('./web_hello.js');
            await app.default();
        },
        onError(error) { $('status').textContent = String(error); },
    });
    try {
        backend = await session.ready;
        $('status').textContent = backend;
    } catch (error) {
        $('status').textContent = String(error);
    } finally {
        $('restart').disabled = false;
    }
}
$('restart').onclick = () => {
    session.shutdown();
    if (backend === 'worker') void startDemo();
    else location.reload();
};
await startDemo();
