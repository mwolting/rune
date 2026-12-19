// Timestamps use a common epoch across the window and dedicated worker.
export const now = () => performance.timeOrigin + performance.now();

export function measure(port) {
    let count = 0, last, first, maxGap = 0, input, latency;
    const times = [];
    globalThis.runeStress = () => {
        const at = now();
        if (last !== undefined) maxGap = Math.max(maxGap, at - last);
        if (input !== undefined) {
            latency = at - input;
            input = undefined;
        }
        first ??= at;
        last = at;
        count++;
        times.push(at);
        if (times.length > 180) times.shift();
    };
    port.onmessage = ({ data }) => {
        if (data.type === 'input') input = data.at;
        if (data.type === 'sample') {
            port.postMessage({ count, first, last, maxGap, latency, times });
            maxGap = 0;
        }
    };
}

if (globalThis.__runeWorker) measure(__runeWorker.ports.metrics);
