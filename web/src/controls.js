// HAIRLINE-VIII control units (design_handoff_hairline_viii/README.md §6).
// Every unit is a label / control / value stack bound to one parameter.
import { paramById, toNorm, fromNorm, formatValue } from './store.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v);
    }
    node.append(...children.filter((c) => c != null));
    return node;
}

function svg(tag, attrs = {}, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    node.append(...children);
    return node;
}

/* Shared shell: label on top, control in the middle, value underneath. */
function unit(kind, label, control, value) {
    return el('div', { class: `unit unit-${kind}` },
        el('div', { class: 'unit-label', text: label }),
        el('div', { class: 'unit-control' }, control),
        value ?? el('div', { class: 'unit-value' }));
}

/* Calls fn (value) now and whenever the parameter changes. */
function bind(store, id, fn) {
    fn(store.get(id));
    store.subscribe((changed, value) => { if (changed === id) fn(value); });
}

// ---- §6.1 RefinedKnob --------------------------------------------------------
function knobGraphic() {
    const tick = (deg) => {
        const rad = (deg - 90) * Math.PI / 180;
        return svg('line', {
            class: 'k-end',
            x1: 50 + Math.cos(rad) * 40, y1: 50 + Math.sin(rad) * 40,
            x2: 50 + Math.cos(rad) * 46, y2: 50 + Math.sin(rad) * 46,
        });
    };
    const pointer = svg('g', {},
        svg('line', { class: 'k-pointer', x1: 50, y1: 50, x2: 50, y2: 22 }),
        svg('circle', { class: 'k-dot', cx: 50, cy: 50, r: 2.2 }));
    const root = svg('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' },
        svg('path', { class: 'k-arc', d: 'M 21.7,78.3 A 40,40 0 1 1 78.3,78.3' }),
        tick(-135), tick(135),
        svg('line', { class: 'k-top', x1: 50, y1: 6, x2: 50, y2: 12 }),
        svg('circle', { class: 'k-body', cx: 50, cy: 50, r: 30 }),
        pointer);
    return { root, pointer };
}

/*  Drag up/down (or sideways) to turn, Shift for fine control, double-click
    to reset, wheel and arrow keys to nudge. */
export function knobUnit(store, id, label, { size = 'm' } = {}) {
    const p = paramById(id);
    const { root, pointer } = knobGraphic();
    const value = el('div', { class: 'unit-value' });
    const knob = el('div', {
        class: `knob knob-${size}`, role: 'slider', tabindex: '0',
        'aria-label': p.label, 'aria-valuemin': p.min, 'aria-valuemax': p.max,
    }, root);

    bind(store, id, (v) => {
        pointer.setAttribute('transform', `rotate(${-135 + toNorm(p, v) * 270} 50 50)`);
        const text = formatValue(p, v);
        value.textContent = text;
        knob.setAttribute('aria-valuenow', v);
        knob.setAttribute('aria-valuetext', text);
    });

    const nudge = (delta) => store.setNorm(id, store.getNorm(id) + delta);

    let drag = null;
    knob.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        knob.setPointerCapture(e.pointerId);
        knob.focus({ preventScroll: true });
        drag = { x: e.clientX, y: e.clientY, norm: store.getNorm(id) };
        knob.classList.add('dragging');
        e.preventDefault();
    });
    knob.addEventListener('pointermove', (e) => {
        if (! drag) return;
        // Accumulate from the last event so Shift can be pressed mid-drag.
        const travel = (drag.y - e.clientY) + (e.clientX - drag.x);
        drag.norm = Math.min(1, Math.max(0, drag.norm + travel / (e.shiftKey ? 1600 : 180)));
        drag.x = e.clientX;
        drag.y = e.clientY;
        store.setNorm(id, drag.norm);
    });
    const endDrag = () => { drag = null; knob.classList.remove('dragging'); };
    knob.addEventListener('pointerup', endDrag);
    knob.addEventListener('pointercancel', endDrag);
    knob.addEventListener('dblclick', () => store.reset(id));
    knob.addEventListener('wheel', (e) => {
        e.preventDefault();
        nudge((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 0.002 : 0.02));
    }, { passive: false });
    knob.addEventListener('keydown', (e) => {
        const step = e.shiftKey ? 0.002 : 0.02;
        const moves = {
            ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step,
            PageUp: 0.1, PageDown: -0.1,
        };
        if (e.key in moves) nudge(moves[e.key]);
        else if (e.key === 'Home') store.setNorm(id, 0);
        else if (e.key === 'End') store.setNorm(id, 1);
        else if (e.key === 'Delete' || e.key === 'Backspace') store.reset(id);
        else return;
        e.preventDefault();
    });

    return unit('knob', label, knob, value);
}

// ---- §6.7 SelectorUnit -------------------------------------------------------
export function selectFor(store, id, { labels } = {}) {
    const p = paramById(id);
    const select = el('select', { class: 'selector', 'aria-label': p.label });
    p.choices.forEach((choice, i) =>
        select.append(el('option', { value: i, text: (labels?.[i] ?? choice).toUpperCase() })));
    select.addEventListener('change', () => store.set(id, Number(select.value)));
    bind(store, id, (v) => { select.value = String(v); });
    return select;
}

export function choiceUnit(store, id, label, options) {
    return unit('choice', label, selectFor(store, id, options));
}

// ---- ToggleSquare ------------------------------------------------------------
export function toggleUnit(store, id, label) {
    const p = paramById(id);
    const button = el('button', { class: 'toggle', type: 'button', 'aria-label': p.label });
    button.addEventListener('click', () => store.set(id, store.get(id) ? 0 : 1));
    bind(store, id, (v) => button.setAttribute('aria-pressed', v ? 'true' : 'false'));
    return unit('toggle', label, button);
}

// ---- §6.5 Waveform preview ---------------------------------------------------
/* Each shape maps (0..1 knob position of an optional modifier) -> path. */
const repeat = (count, period, segment) =>
    Array.from({ length: count }, (_, i) => segment(4 + i * period)).join(' ');

export const WAVE_SHAPES = {
    saw: () => 'M 4,30 ' + repeat(4, 20, (x) => `L ${x + 20},6 L ${x + 20},30`).replace(/ L 84,30$/, ''),
    pulse: (width = 0.5) => 'M 4,30 ' + repeat(4, 20, (x) => {
        const edge = (x + 20 * width).toFixed(1);
        return `L ${x},6 L ${edge},6 L ${edge},30 L ${x + 20},30`;
    }),
    tri: () => 'M 4,30 ' + repeat(4, 20, (x) => `L ${x + 10},6 L ${x + 20},30`),
    square: () => WAVE_SHAPES.pulse(0.5),
    sawdown: () => 'M 4,6 ' + repeat(4, 20, (x) => `L ${x + 20},30 L ${x + 20},6`).replace(/ L 84,6$/, ''),
    sh: () => {
        const levels = [20, 9, 26, 13, 30, 7, 22, 15];
        return `M 4,${levels[0]} ` + levels.map((y, i) =>
            `L ${4 + i * 10},${y} L ${14 + i * 10},${y}`).join(' ');
    },
};

/*  kinds: one WAVE_SHAPES key per choice. widthParam (optional) is a pulse
    width parameter that the pulse drawing follows. */
export function waveUnit(store, id, label, kinds, { widthParam } = {}) {
    const p = paramById(id);
    const path = svg('path', { class: 'w-path' });
    const preview = svg('svg', { viewBox: '0 0 88 36', class: 'wave-svg', 'aria-hidden': 'true' },
        svg('rect', { class: 'w-frame', x: 0.5, y: 0.5, width: 87, height: 35 }),
        svg('line', { class: 'w-zero', x1: 0, y1: 18, x2: 88, y2: 18 }),
        path);
    const value = el('div', { class: 'unit-value' });

    const step = (delta) => {
        const count = p.choices.length;
        store.set(id, (store.get(id) + delta + count) % count);
    };
    const arrow = (text, delta, name) => el('button', {
        class: 'wave-arrow', type: 'button', text,
        'aria-label': `${p.label}: ${name}`, onclick: () => step(delta),
    });
    const face = el('button', {
        class: 'wave-face', type: 'button', 'aria-label': `${p.label}: next`,
        onclick: () => step(1),
    }, preview);

    const redraw = () => {
        const v = store.get(id);
        path.setAttribute('d', WAVE_SHAPES[kinds[v]](widthParam ? store.get(widthParam) : undefined));
        value.textContent = formatValue(p, v).toLowerCase();
    };
    bind(store, id, redraw);
    if (widthParam) bind(store, widthParam, redraw);

    return unit('wave', label,
        el('div', { class: 'wave' }, arrow('‹', -1, 'previous'), face, arrow('›', 1, 'next')),
        value);
}

// ---- §6.9 LineButton ---------------------------------------------------------
export function lineButton(text, onclick, attrs = {}) {
    return el('button', { class: 'line-button', type: 'button', text, onclick, ...attrs });
}
