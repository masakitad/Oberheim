// Parameter store: the web stand-in for JUCE's AudioProcessorValueTreeState.
// Holds every parameter's real-world value, converts to and from the 0..1
// knob position with the same skew as the native NormalisableRange, and runs
// the SIMPLE-view macro mappings (port of Source/MacroBridge.h).
import { PARAMS } from './params.gen.js';

export { PARAMS };

export const PARAM_INDEX = new Map(PARAMS.map((p, i) => [p.id, i]));

export function paramById(id) {
    const index = PARAM_INDEX.get(id);
    if (index === undefined) throw new Error(`unknown parameter "${id}"`);
    return PARAMS[index];
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* Real value -> 0..1 (juce::NormalisableRange::convertTo0to1). */
export function toNorm(p, value) {
    const n = clamp((value - p.min) / (p.max - p.min), 0, 1);
    return p.type === 'float' && p.skew !== 1 ? Math.pow(n, p.skew) : n;
}

/* 0..1 -> real value (convertFrom0to1); choices and bools snap to integers. */
export function fromNorm(p, norm) {
    const n = clamp(norm, 0, 1);
    if (p.type !== 'float') return Math.round(p.min + n * (p.max - p.min));
    const shaped = p.skew !== 1 && n > 0 ? Math.exp(Math.log(n) / p.skew) : n;
    return p.min + shaped * (p.max - p.min);
}

function sanitise(p, value) {
    if (! Number.isFinite(value)) return p.def;
    const v = clamp(value, p.min, p.max);
    return p.type === 'float' ? v : Math.round(v);
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/* MIDI note -> name, with middle C (60) labelled C4 like the native keyboard. */
export function noteName(midi) {
    return NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}

const signed = (v, digits) => (v > 0 ? '+' : '') + v.toFixed(digits);

export function formatValue(p, value) {
    if (p.type === 'choice') return p.choices[value] ?? '';
    if (p.type === 'bool') return value ? 'on' : 'off';
    if (p.id === 'split_point') return noteName(Math.floor(value));
    if (p.id === 'reverb_modulation') return (value * 1000).toFixed(2) + ' ms';
    switch (p.unit) {
        case 'Hz': return value >= 1000 ? (value / 1000).toFixed(2) + ' kHz'
                                        : value.toFixed(value < 100 ? 2 : 0) + ' Hz';
        case 's':  return value < 1 ? (value * 1000).toFixed(value < 0.01 ? 1 : 0) + ' ms'
                                    : value.toFixed(2) + ' s';
        case 'ms': return value.toFixed(0) + ' ms';
        case 'dB': return signed(value, 1) + ' dB';
        case 'ct': return signed(value, 0) + ' ct';
        case 'st': return (p.min < 0 ? signed(value, 2) : value.toFixed(2)) + ' st';
        default:   return p.min < 0 ? signed(value, 2) : value.toFixed(2);
    }
}

const lerp = (v, a, b) => a + v * (b - a);

/* One macro knob -> several parameters. Same curves as MacroBridge. */
const MACROS = {
    macro_tone: (v) => ({
        cutoff:     80 * Math.pow(250, v),              // 80 Hz .. 20 kHz, log
        env_amount: lerp(v, 0.05, 0.85),
        resonance:  v <= 0.6 ? 0 : lerp((v - 0.6) / 0.4, 0, 0.45),
        filt_d:     lerp(v, 0.50, 0.18),                // brighter = pluckier
    }),
    macro_motion: (v) => ({
        lfo_to_vcf:  v * 0.40,
        lfo_rate:    lerp(v, 0.5, 5.0),
        lfo_to_vco1: v * 0.04,
        drift_depth: lerp(v, 0.03, 0.12),
        lfo_to_pwm:  v * 0.30,
    }),
    macro_space: (v) => ({
        reverb_mix:     v * 0.65,
        reverb_decay:   lerp(v, 0.40, 0.85),
        delay_mix:      v * 0.30,
        delay_feedback: lerp(v, 0.20, 0.45),
    }),
};

export class ParamStore {
    constructor() {
        this.values = PARAMS.map((p) => p.def);
        this.listeners = new Set();
    }

    /* fn (id, value, index) is called after every change. */
    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    get(id) { return this.values[PARAM_INDEX.get(id)]; }

    getNorm(id) { return toNorm(paramById(id), this.get(id)); }

    /*  macros: false writes the value without running the macro mapping --
        used when loading a patch, where the stored cutoff etc. must win over
        whatever the stored macro position would derive. */
    set(id, value, { macros = true } = {}) {
        const index = PARAM_INDEX.get(id);
        if (index === undefined) return;
        const p = PARAMS[index];
        const v = sanitise(p, value);
        if (v === this.values[index]) return;
        this.values[index] = v;
        for (const fn of this.listeners) fn(id, v, index);

        if (macros && MACROS[id]) {
            for (const [target, targetValue] of Object.entries(MACROS[id](v)))
                this.set(target, targetValue);
        }
    }

    setNorm(id, norm) { this.set(id, fromNorm(paramById(id), norm)); }

    reset(id) { this.set(id, paramById(id).def); }

    /* Every parameter as { id: value } -- a full patch. */
    snapshot() {
        return Object.fromEntries(PARAMS.map((p, i) => [p.id, this.values[i]]));
    }

    /*  Clean-load a patch (same semantics as loadCurrentPatchFromXml): every
        parameter the patch does not mention goes back to its default.
        `keep` lists ids that describe the UI rather than the sound. */
    loadPatch(values, keep = ['view_mode']) {
        for (const p of PARAMS) {
            if (keep.includes(p.id)) continue;
            const v = values[p.id];
            this.set(p.id, typeof v === 'number' ? v : p.def, { macros: false });
        }
    }
}
