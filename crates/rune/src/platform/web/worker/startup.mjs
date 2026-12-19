// Both realms use the same wasm-bindgen contract. The document authorizes the
// worker's app import only after pre-start modules have finished successfully.
export async function initialize({appUrl, wasmUrl, loaders = {}, startExport}, load, stopped) {
    let {chunkLoader, manifest} = loaders;
    if (loaders.variants) {
        const {selectGpuVariant, variantPaths} = await load(loaders.variants);
        const {variant} = await selectGpuVariant();
        if (stopped()) return;
        const baseUrl = new URL('.', loaders.variants).href;
        ({js: appUrl, wasm: wasmUrl, chunkLoader, manifest} = variantPaths(variant, {baseUrl}));
    }
    const app = await load(appUrl);
    if (stopped()) return;
    if (typeof app.default !== 'function') throw new TypeError('Expected a wasm-bindgen initializer');
    if (chunkLoader) {
        const {createSplitLoader} = await load(chunkLoader);
        if (stopped()) return;
        const split = createSplitLoader({manifestUrl: manifest});
        try {
            const [mainModule] = await Promise.all([split.compileMain(wasmUrl), split.getManifest()]);
            if (stopped()) return split.destroy();
            const exports = await app.default({module_or_path: mainModule});
            split.bindMain(exports, {mainModule});
        } catch (error) {
            split.destroy();
            throw error;
        }
    } else if (wasmUrl === null) await app.default();
    else await app.default({module_or_path: wasmUrl});
    if (stopped() || startExport === null) return;
    if (!Object.hasOwn(app, startExport) || typeof app[startExport] !== 'function') {
        throw new TypeError(`Rune app must export a function named ${startExport}`);
    }
    await app[startExport]();
}
