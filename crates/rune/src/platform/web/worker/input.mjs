import { normalizeTextarea, rawToDom, domToRaw, replacement } from '../bridge.js';
import { validInput } from './protocol.mjs';

const modifiers = event => ({
    altKey: !!event.altKey, ctrlKey: !!event.ctrlKey, metaKey: !!event.metaKey, shiftKey: !!event.shiftKey,
});

export function installInput(root, field, { listen, emit, onGesture, report }) {
    const document = root.ownerDocument;
    const window = document.defaultView;
    let focused = document.hasFocus() && root.contains(document.activeElement);
    let ime = { phase: 'idle' };
    let textInput = false;
    let keydown;
    let mirror;

    function syncMirror(value) {
        if (ime.phase === 'composing' && !value.reset) return;
        if (value.reset) resetComposition();
        field.inputMode = value.mode;
        field.autocomplete = value.secure ? 'off' : value.autocomplete;
        field.spellcheck = !value.secure;
        field.style.webkitTextSecurity = value.secure ? 'disc' : '';
        const {dom, crlfs} = normalizeTextarea(value.text);
        mirror = {...value, dom, crlfs};
        if (field.value !== dom) field.value = dom;
        const a = rawToDom(value.anchor, crlfs);
        const b = rawToDom(value.focus, crlfs);
        field.setSelectionRange(Math.min(a, b), Math.max(a, b), a > b ? 'backward' : 'forward');
    }

    listen(field, 'select', () => {
        if (!mirror || mirror.secure || ime.phase === 'composing' || field.value !== mirror.dom) return;
        const start = domToRaw(field.selectionStart, mirror.crlfs);
        const end = domToRaw(field.selectionEnd, mirror.crlfs);
        const backward = field.selectionDirection === 'backward';
        const anchor = backward ? end : start;
        const focus = backward ? start : end;
        if (anchor === mirror.anchor && focus === mirror.focus) return;
        send({type: 'selection', revision: mirror.revision, anchor, focus});
    });

    function insertedText(event) {
        if (event.data != null) return event.data;
        if (!mirror) return field.value;
        return replacement(mirror.dom, field.value, false, field.selectionStart, null).text;
    }

    function send(event) {
        if (validInput(event)) emit(event);
        else report(new RangeError(`Rune worker input exceeds protocol bounds (${event.type})`));
    }

    function gesture(event) {
        if (!event.isTrusted || !onGesture) return;
        try {
            onGesture(event);
        } catch (error) {
            report(error);
        }
    }

    function focusTarget() {
        (textInput ? field : root).focus({ preventScroll: true });
    }

    function resetComposition() {
        if (ime.phase === 'composing') send({ type: 'compositionend', text: '' });
        ime = { phase: 'idle' };
        field.value = '';
        mirror = undefined;
    }

    function setFocused(value) {
        if (focused === value) return;
        focused = value;
        if (!value) {
            keydown = undefined;
            resetComposition();
        }
        send({ type: 'focus', focused });
    }

    function setTextInput(value) {
        if (textInput === value) return;
        textInput = value;
        if (value) {
            field.hidden = false;
            if (focused && !document.activeElement?.closest?.('[data-rune-a11y]')) focusTarget();
        } else {
            resetComposition();
            if (document.activeElement === field) root.focus({ preventScroll: true });
            field.hidden = true;
        }
    }

    listen(root, 'focusin', () => setFocused(document.hasFocus()));
    listen(root, 'focusout', event => {
        if (!root.contains(event.relatedTarget)) setFocused(false);
    });
    listen(field, 'blur', () => resetComposition());
    listen(window, 'blur', () => setFocused(false));
    listen(window, 'focus', () => setFocused(root.contains(document.activeElement)));

    function position(event) {
        const rect = root.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerleave']) {
        listen(root, type, event => {
            if (type === 'pointerdown') {
                gesture(event);
                if (event.button === 0) {
                    event.preventDefault();
                    focusTarget();
                }
                try { root.setPointerCapture(event.pointerId); } catch { /* The pointer may have ended. */ }
            }
            if (type === 'pointerup') gesture(event);
            send({
                type, ...position(event), ...modifiers(event),
                pointerId: event.pointerId, pointerType: event.pointerType ?? '',
                isPrimary: !!event.isPrimary, button: event.button, buttons: event.buttons,
                pressure: event.pressure ?? 0, tangentialPressure: event.tangentialPressure ?? 0,
                tiltX: event.tiltX ?? 0, tiltY: event.tiltY ?? 0, twist: event.twist ?? 0,
                width: event.width ?? 1, height: event.height ?? 1,
            });
        });
    }

    listen(root, 'wheel', event => {
        const { deltaMode, deltaX, deltaY } = event;
        event.preventDefault();
        send({ type: 'wheel', ...position(event), ...modifiers(event), deltaX, deltaY, deltaMode });
    }, { passive: false });
    listen(root, 'contextmenu', event => event.preventDefault());

    for (const type of ['keydown', 'keyup']) {
        listen(root, type, event => {
            const fromField = event.target === field;
            if (type === 'keydown') {
                ime = ime.phase === 'committed' ? { phase: 'idle' } : ime;
                keydown = { key: event.key, time: event.timeStamp };
                gesture(event);
                if (!fromField && !event.altKey && !event.ctrlKey && !event.metaKey
                    && [' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
                    event.preventDefault();
                }
            } else if (keydown?.key === event.key) keydown = undefined;
            send({
                type, key: event.key, code: event.code, repeat: !!event.repeat,
                isComposing: !!event.isComposing || ime.phase === 'composing', textInput: fromField,
                ...modifiers(event),
            });
        });
    }

    listen(field, 'beforeinput', event => {
        if (ime.phase === 'composing' || event.isComposing) return;
        const kind = event.inputType;
        // Mobile editing commands may arrive without a matching DOM keydown.
        const key = kind === 'deleteContentBackward' ? 'Backspace'
            : kind === 'deleteContentForward' ? 'Delete'
            : (kind === 'insertLineBreak' || kind === 'insertParagraph') ? 'Enter' : null;
        if (!key) return;
        event.preventDefault();
        if (keydown?.key === key && event.timeStamp - keydown.time <= 50) return;
        for (const type of ['keydown', 'keyup']) {
            send({
                type, key, code: key, repeat: false, isComposing: false, textInput: true,
                altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
            });
        }
    });

    listen(field, 'compositionstart', event => {
        ime = { phase: 'composing' };
        send({ type: 'compositionstart', text: event.data ?? '' });
    });
    listen(field, 'compositionupdate', event => {
        if (ime.phase === 'composing') send({ type: 'compositionupdate', text: event.data ?? '' });
    });
    listen(field, 'compositionend', event => {
        if (ime.phase !== 'composing') return;
        const text = insertedText(event);
        ime = { phase: 'committed', text, time: event.timeStamp };
        field.value = '';
        send({ type: 'compositionend', text });
    });
    listen(field, 'input', event => {
        if (ime.phase === 'composing' || event.isComposing) return;
        const previous = ime;
        ime = { phase: 'idle' };
        const text = insertedText(event);
        field.value = '';
        if (event.inputType === 'insertFromComposition' || event.inputType === 'insertCompositionText'
            || event.inputType === 'insertFromPaste' || event.inputType === 'insertFromPasteAsQuotation'
            // Some engines emit plain insertText immediately after compositionend.
            || (previous.phase === 'committed' && previous.text === text && event.timeStamp - previous.time <= 50)) return;
        if (text) send({ type: 'input', text });
    });

    return {
        setTextInput, syncMirror,
        caret({x, y, w, h}) {
            Object.assign(field.style, {
                left: x + 'px', top: y + 'px', width: Math.max(1, w) + 'px', height: Math.max(1, h) + 'px',
            });
        },
    };
}
