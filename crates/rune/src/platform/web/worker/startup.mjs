// Both realms use the same wasm-bindgen contract. The document authorizes the
// worker's app import only after pre-start modules have finished successfully.
export async function initialize({appUrl, wasmUrl, startExport}, load, stopped) {
    const app = await load(appUrl);
    if (stopped()) return;
    if (typeof app.default !== 'function') throw new TypeError('Expected a wasm-bindgen initializer');
    if (wasmUrl === null) await app.default();
    else await app.default({module_or_path: wasmUrl});
    if (stopped() || startExport === null) return;
    if (!Object.hasOwn(app, startExport) || typeof app[startExport] !== 'function') {
        throw new TypeError(`Rune app must export a function named ${startExport}`);
    }
    await app[startExport]();
}
