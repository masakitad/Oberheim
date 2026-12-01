// On-screen keyboard (handoff §6.12) plus PC-keyboard note entry.
// Shows C1..C8 when there is room; on narrow screens it shows as many octaves
// as fit, starting at the octave selected with the ‹ › buttons.
import { el } from './controls.js';
import { noteName } from './store.js';

const WHITE_SEMIS = [0, 2, 4, 5, 7, 9, 11];
const BLACK_AFTER_WHITE = { 0: 1, 1: 3, 3: 6, 4: 8, 5: 10 };   // white index -> semitone
const FULL_LOW = 24, FULL_HIGH = 108;                           // C1 .. C8
const MIN_KEY_WIDTH = 17;

// Physical key (KeyboardEvent.code) -> semitones above the base octave's C.
const PC_KEYS = {
    KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7,
    KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15,
    Semicolon: 16,
};

export class Keyboard {
    /*  callbacks: noteOn (note, velocity), noteOff (note), onOctave (octave) */
    constructor({ noteOn, noteOff, onOctave, octave = 3 }) {
        this.noteOn = noteOn;
        this.noteOff = noteOff;
        this.onOctave = onOctave ?? (() => {});
        this.octave = octave;                 // PC key 'A' plays C<octave>
        this.keyEls = new Map();              // midi note -> element
        this.lit = new Map();                 // midi note -> hold count
        this.pointers = new Map();            // pointerId -> midi note
        this.pcHeld = new Map();              // event.code -> midi note

        this.octaveLabel = el('div', { class: 'kbd-oct-label' });
        this.ticks = el('div', { class: 'kbd-ticks' });
        this.keys = el('div', { class: 'kbd-keys' });
        this.dimension = el('span', { class: 'kbd-dim-text' });
        this.element = el('div', { class: 'kbd' },
            el('div', { class: 'kbd-oct' },
                this.octaveLabel,
                el('div', { class: 'kbd-oct-buttons' },
                    el('button', { type: 'button', class: 'kbd-oct-btn', text: '‹',
                                   'aria-label': 'Octave down', onclick: () => this.shiftOctave(-1) }),
                    el('button', { type: 'button', class: 'kbd-oct-btn', text: '›',
                                   'aria-label': 'Octave up', onclick: () => this.shiftOctave(1) }))),
            el('div', { class: 'kbd-main' },
                this.ticks,
                this.keys,
                el('div', { class: 'kbd-dim' }, this.dimension)));

        this.keys.addEventListener('pointerdown', (e) => this.pointerDown(e));
        this.keys.addEventListener('pointermove', (e) => this.pointerMove(e));
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
            this.keys.addEventListener(type, (e) => this.pointerUp(e));
        this.keys.addEventListener('contextmenu', (e) => e.preventDefault());

        window.addEventListener('keydown', (e) => this.keyDown(e));
        window.addEventListener('keyup', (e) => this.keyUp(e));
        window.addEventListener('blur', () => this.releaseAll());
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.releaseAll();
        });

        new ResizeObserver(() => this.layout()).observe(this.keys);
        this.updateOctaveLabel();
    }

    // ---- Layout ----------------------------------------------------------
    layout() {
        const width = this.keys.clientWidth;
        if (width === 0) return;

        let low = FULL_LOW, high = FULL_HIGH;
        const fullWhites = 50;
        if (width / fullWhites < MIN_KEY_WIDTH) {
            const octaves = Math.max(1, Math.floor((width / MIN_KEY_WIDTH - 1) / 7));
            low = Math.min(12 * (this.octave + 1), FULL_HIGH - 12 * octaves);
            high = low + 12 * octaves;
        }
        if (low === this.low && high === this.high) return;
        this.low = low;
        this.high = high;

        this.releasePointers();
        this.keys.replaceChildren();
        this.ticks.replaceChildren();
        this.keyEls.clear();

        const whites = [];
        for (let n = low; n <= high; ++n)
            if (WHITE_SEMIS.includes(n % 12)) whites.push(n);
        const w = 100 / whites.length;

        whites.forEach((note, i) => {
            const isC = note % 12 === 0;
            const key = el('div', { class: 'key white', 'data-note': note,
                                    style: `left:${i * w}%;width:${w}%` });
            if (isC) key.append(el('span', { class: 'key-label', text: noteName(note) }));
            this.keys.append(key);
            this.keyEls.set(note, key);
            this.ticks.append(el('i', { class: isC ? 'c' : '', style: `left:${(i + 0.5) * w}%` }));
        });
        whites.forEach((note, i) => {
            const semi = BLACK_AFTER_WHITE[WHITE_SEMIS.indexOf(note % 12)];
            if (semi === undefined || note + 1 > high) return;
            const key = el('div', { class: 'key black', 'data-note': note + 1,
                                    style: `left:${(i + 1) * w - w * 0.32}%;width:${w * 0.64}%` });
            this.keys.append(key);
            this.keyEls.set(note + 1, key);
        });

        this.dimension.textContent =
            `${noteName(low)} — ${noteName(high)} · ${whites.length} keys`;
        for (const [note, count] of this.lit)
            if (count > 0) this.keyEls.get(note)?.classList.add('down');
    }

    // ---- Key highlighting (also driven by incoming MIDI) -------------------
    light(note, on) {
        const count = Math.max(0, (this.lit.get(note) ?? 0) + (on ? 1 : -1));
        this.lit.set(note, count);
        this.keyEls.get(note)?.classList.toggle('down', count > 0);
    }

    clearLights() {
        this.lit.clear();
        for (const key of this.keyEls.values()) key.classList.remove('down');
    }

    press(note, velocity) {
        this.light(note, true);
        this.noteOn(note, velocity);
    }

    release(note) {
        this.light(note, false);
        this.noteOff(note);
    }

    // ---- Pointer (mouse / touch / pen), with glissando ---------------------
    hit(e) {
        const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.key');
        if (! target || ! this.keys.contains(target)) return null;
        const rect = target.getBoundingClientRect();
        // Lower on the key = harder, like the native on-screen keyboard.
        const depth = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
        return { note: Number(target.dataset.note), velocity: 0.35 + 0.65 * depth };
    }

    pointerDown(e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const hit = this.hit(e);
        if (! hit) return;
        e.preventDefault();
        this.keys.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, hit.note);
        this.press(hit.note, hit.velocity);
    }

    pointerMove(e) {
        if (! this.pointers.has(e.pointerId)) return;
        const hit = this.hit(e);
        const current = this.pointers.get(e.pointerId);
        if (! hit || hit.note === current) return;
        this.release(current);
        this.pointers.set(e.pointerId, hit.note);
        this.press(hit.note, hit.velocity);
    }

    pointerUp(e) {
        if (! this.pointers.has(e.pointerId)) return;
        this.release(this.pointers.get(e.pointerId));
        this.pointers.delete(e.pointerId);
    }

    releasePointers() {
        for (const note of this.pointers.values()) this.release(note);
        this.pointers.clear();
    }

    // ---- PC keyboard: A W S E D F T G Y H U J K ... and Z / X for octaves ---
    keyDown(e) {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target instanceof Element
            && e.target.closest('input, textarea, select, [contenteditable]')) return;

        if (e.code === 'KeyZ') { this.shiftOctave(-1); e.preventDefault(); return; }
        if (e.code === 'KeyX') { this.shiftOctave(1);  e.preventDefault(); return; }

        const semis = PC_KEYS[e.code];
        if (semis === undefined || this.pcHeld.has(e.code)) return;
        const note = 12 * (this.octave + 1) + semis;
        if (note > 127) return;
        e.preventDefault();
        this.pcHeld.set(e.code, note);
        this.press(note, 0.8);
    }

    keyUp(e) {
        const note = this.pcHeld.get(e.code);
        if (note === undefined) return;
        this.pcHeld.delete(e.code);
        this.release(note);
    }

    releaseAll() {
        this.releasePointers();
        for (const note of this.pcHeld.values()) this.release(note);
        this.pcHeld.clear();
    }

    shiftOctave(delta) {
        const next = Math.min(7, Math.max(0, this.octave + delta));
        if (next === this.octave) return;
        // Held PC keys keep their original pitch until released.
        this.octave = next;
        this.updateOctaveLabel();
        this.low = undefined;          // narrow layouts follow the octave
        this.layout();
        this.onOctave(next);
    }

    updateOctaveLabel() {
        this.octaveLabel.textContent = `oct C${this.octave}`;
    }
}
