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
            if (focused) focusTarget();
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
        const text = event.data ?? field.value;
        ime = { phase: 'committed', text, time: event.timeStamp };
        field.value = '';
        send({ type: 'compositionend', text });
    });
    listen(field, 'input', event => {
        if (ime.phase === 'composing' || event.isComposing) return;
        const previous = ime;
        ime = { phase: 'idle' };
        const text = event.data ?? field.value;
        field.value = '';
        if (event.inputType === 'insertFromComposition' || event.inputType === 'insertCompositionText'
            || event.inputType === 'insertFromPaste' || event.inputType === 'insertFromPasteAsQuotation'
            // Some engines emit plain insertText immediately after compositionend.
            || (previous.phase === 'committed' && previous.text === text && event.timeStamp - previous.time <= 50)) return;
        if (text) send({ type: 'input', text });
    });

    listen(root, 'paste', event => {
        if (!event.clipboardData) return;
        event.preventDefault();
        const text = event.clipboardData.getData('text/plain');
        if (text) send({ type: 'paste', text });
    });
    for (const type of ['copy', 'cut']) {
        listen(root, type, event => {
            event.preventDefault();
            send({ type });
        });
    }

    return { setTextInput };
}
