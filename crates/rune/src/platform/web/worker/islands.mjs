// Each child has its own input mailbox and pair of surfaces. The port ends in
// the original worker, so shared-state islands operate on the same Rust state.
export const MAX_ISLANDS = 32;

export function mountIsland(document, id, port, launch, onGesture, report, remove) {
    const canvas = document.getElementById(id);
    if (!(canvas instanceof document.defaultView.HTMLCanvasElement) || !canvas.isConnected) {
        throw new Error('Rune island requires a connected canvas: ' + id);
    }
    const container = document.createElement('div');
    // Keep the original node and its listeners intact for shutdown/recreation.
    for (const attr of canvas.attributes) {
        if (['id', 'class', 'style', 'title', 'dir', 'lang'].includes(attr.name)
            || attr.name.startsWith('aria-') || attr.name.startsWith('data-')) {
            container.setAttribute(attr.name, attr.value);
        }
    }
    const {width, height} = canvas.getBoundingClientRect();
    canvas.replaceWith(container);
    if (!container.style.width && width) container.style.width = width + 'px';
    if (!container.style.height && height) container.style.height = height + 'px';
    let closed = false;
    let child;
    function close() {
        if (closed) return;
        closed = true;
        child?.shutdown();
        container.replaceWith(canvas);
        remove();
    }
    try {
        child = launch({container, appUrl: document.baseURI, onGesture, onError: report}, {port, close});
        child.ready.catch(close);
    } catch (error) {
        close();
        throw error;
    }
    return close;
}
