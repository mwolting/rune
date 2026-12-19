import { setFullScreen, toggleFullScreen, syncKeepAwake, syncInhibitShortcuts } from '../bridge.js';
import { assignLink, historyBack, openLink, pushUrl, replaceUrl, resolveLink, watchLocation } from '../platform.js';

const url = value => typeof value === 'string' && value.length > 0 && value.length <= 8192;
const flag = value => typeof value === 'boolean';
const preferences = {
    reduced: '(prefers-reduced-motion: reduce)',
    increased: '(prefers-contrast: more)',
    reducedTransparency: '(prefers-reduced-transparency: reduce)',
};

export function snapshot(document) {
    const window = document.defaultView;
    return {
        href: window.location?.href ?? document.baseURI,
        base: document.baseURI,
        ...Object.fromEntries(Object.entries(preferences).map(([name, query]) => [name, window.matchMedia(query).matches])),
    };
}

export function validSnapshot(value) {
    return url(value?.href) && url(value.base) && Object.keys(preferences).every(key => flag(value[key]));
}

export function validRequest(value) {
    switch (value?.kind) {
        case 'open': case 'assign': case 'push': case 'replace': return url(value.href);
        case 'back': return true;
        case 'title': return typeof value.title === 'string' && value.title.length <= 4096;
        case 'fullscreen': return flag(value.active) || value.active === null;
        case 'awake': case 'inhibit': case 'confirm': return flag(value.active);
        default: return false;
    }
}

export function validResponse(value) {
    switch (value?.kind) {
        case 'location': return url(value.href) && ['pop', 'hash', 'sync'].includes(value.source);
        case 'preferences': return validSnapshot(value);
        case 'network': return true;
        case 'fullscreen': return flag(value.active);
        case 'shortcuts_inhibit': return ['active','inactive','permission_required','unsupported'].includes(value.status);
        default: return false;
    }
}

export function mount(root, send, report) {
    const document = root.ownerDocument;
    const window = document.defaultView;
    const h = {
        send, canvas: root, embedded: root.parentElement !== document.body,
        focusContainer: root, wakeLockGen: 0, shortcutsLockGen: 0,
    };
    const cleanup = [];
    function listen(target, event, handler) {
        target.addEventListener(event, handler);
        cleanup.push(() => target.removeEventListener(event, handler));
    }
    const sync = (href, source) => { if (url(href)) send({kind: 'location', href, source}); };
    if (window === globalThis.window) {
        cleanup.push(watchLocation((href, pop) => sync(href, pop ? 'pop' : 'hash')));
    }
    for (const query of Object.values(preferences)) {
        listen(window.matchMedia(query), 'change', () => send({kind: 'preferences', ...snapshot(document)}));
    }
    const network = () => send({kind: 'network'});
    listen(window, 'online', network);
    listen(window, 'offline', network);
    if (window.navigator.connection?.addEventListener) listen(window.navigator.connection, 'change', network);
    function fullscreen() {
        const target = document.fullscreenElement ?? document.webkitFullscreenElement;
        send({kind: 'fullscreen', active: !!target && (target === root || target.contains(root))});
        if (h.inhibitShortcutsWanted) syncInhibitShortcuts(h, true);
    }
    listen(document, 'fullscreenchange', fullscreen);
    listen(document, 'webkitfullscreenchange', fullscreen);
    listen(document, 'visibilitychange', () => {
        if (h.keepAwakeWanted && !document.hidden) syncKeepAwake(h, true);
    });
    function confirm(event) { event.preventDefault(); event.returnValue = ''; }
    return {
        receive(value) {
            try {
                switch (value.kind) {
                    case 'open':
                        if (!openLink(value.href)) report(new Error('Opening a new tab requires user activation'));
                        break;
                    case 'assign': assignLink(resolveLink(value.href)[0]); break;
                    case 'push': sync(pushUrl(value.href), 'sync'); break;
                    case 'replace': sync(replaceUrl(value.href), 'sync'); break;
                    case 'back': historyBack(); break;
                    case 'title': document.title = value.title; break;
                    case 'fullscreen':
                        if (value.active === null) toggleFullScreen(h);
                        else setFullScreen(h, value.active);
                        break;
                    case 'inhibit': syncInhibitShortcuts(h, value.active); break;
                    case 'awake': syncKeepAwake(h, value.active); break;
                    case 'confirm':
                        if (value.active) window.addEventListener('beforeunload', confirm);
                        else window.removeEventListener('beforeunload', confirm);
                        break;
                }
            } catch (error) {
                if (value.kind === 'push' || value.kind === 'replace') sync(window.location.href, 'sync');
                report(error);
            }
        },
        dispose() {
            h.disposed = true;
            window.removeEventListener('beforeunload', confirm);
            syncKeepAwake(h, false);
            syncInhibitShortcuts(h, false);
            for (const remove of cleanup) remove();
        },
    };
}
