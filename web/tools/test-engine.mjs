#!/usr/bin/env node
// Smoke test for ob8.wasm: renders every factory preset offline and checks
// that it makes sound, stays finite, releases to silence and runs faster
// than real time. Usage: node tools/test-engine.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PARAMS, FACTORY_PRESETS } from '../src/params.gen.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000, BLOCK = 128;

function createEngine() {
    const wasi = { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0 };
    const { exports: x } = new WebAssembly.Instance(
        new WebAssembly.Module(readFileSync(join(web, 'ob8.wasm'))),
        { wasi_snapshot_preview1: wasi });
    x._initialize();
    x.ob8_init(SR);
    return x;
}

function loadPreset(x, preset) {
    PARAMS.forEach((p, i) => x.ob8_set_param(i, preset.values[p.id] ?? p.def));
}

/* Renders `seconds` of audio, returns { peak, rms, finite } of the left channel. */
function render(x, seconds) {
    const blocks = Math.ceil(seconds * SR / BLOCK);
    let peak = 0, sum = 0, finite = true;
    for (let b = 0; b < blocks; ++b) {
        x.ob8_process(BLOCK);
        const l = new Float32Array(x.memory.buffer, x.ob8_out_l(), BLOCK);
        const r = new Float32Array(x.memory.buffer, x.ob8_out_r(), BLOCK);
        for (let i = 0; i < BLOCK; ++i) {
            if (! Number.isFinite(l[i]) || ! Number.isFinite(r[i])) finite = false;
            peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
            sum += l[i] * l[i];
        }
    }
    return { peak, rms: Math.sqrt(sum / (blocks * BLOCK)), finite };
}

let failures = 0;
const check = (ok, msg) => { if (! ok) { ++failures; console.log('  FAIL: ' + msg); } };

if (PARAMS.length !== createEngine().ob8_num_params())
    check(false, 'params.gen.js and ob8.wasm disagree on the parameter count; rebuild');

for (const preset of FACTORY_PRESETS) {
    const x = createEngine();
    loadPreset(x, preset);
    for (const n of [48, 55, 60, 64]) x.ob8_note_on(n, 0.8);
    const held = render(x, 1.5);
    for (const n of [48, 55, 60, 64]) x.ob8_note_off(n);
    render(x, 12);                       // let the release and FX tails die away
    const tail = render(x, 0.5);
    console.log(`${preset.name.padEnd(14)} peak ${held.peak.toFixed(3)}  rms ${held.rms.toFixed(4)}`
              + `  tail ${tail.peak.toExponential(1)}  voices ${x.ob8_active_voices()}`);
    check(held.finite && tail.finite, 'non-finite output');
    check(held.rms > 1e-3, 'no sound while notes are held');
    check(held.peak < 4, 'output is implausibly loud');
    check(tail.peak < 1e-3, 'did not decay to silence');
    check(x.ob8_active_voices() === 0, 'voices still active after release');
}

// Turning REL ∞ off must let voices frozen by it decay (patch recall relies on it).
{
    const x = createEngine();
    loadPreset(x, { values: { amp_release_inf: 1 } });
    x.ob8_note_on(60, 0.8);
    render(x, 0.5);
    x.ob8_note_off(60);
    check(render(x, 2).rms > 1e-3, 'REL ∞ did not sustain the released note');
    x.ob8_set_param(PARAMS.findIndex((p) => p.id === 'amp_release_inf'), 0);
    render(x, 12);
    check(x.ob8_active_voices() === 0, 'voice kept ringing after REL ∞ was switched off');
}

// A chord held while the mode changes to Mono must still release.
{
    const x = createEngine();
    loadPreset(x, { values: {} });
    for (const n of [48, 55, 60]) x.ob8_note_on(n, 0.8);
    render(x, 0.2);
    x.ob8_set_param(PARAMS.findIndex((p) => p.id === 'poly_mode'), 4);
    for (const n of [48, 55, 60]) x.ob8_note_off(n);
    render(x, 12);
    check(x.ob8_active_voices() === 0, 'notes stuck after switching to Mono');
}

// PANIC silences everything, including the FX tails.
{
    const x = createEngine();
    loadPreset(x, { values: { reverb_mix: 0.5 } });
    for (const n of [48, 55, 60]) x.ob8_note_on(n, 1);
    render(x, 0.5);
    x.ob8_panic();
    check(render(x, 1).peak < 1e-6, 'sound after PANIC');
}

// Worst case for CPU: unison (all 8 voices) with every FX mixed in.
{
    const x = createEngine();
    loadPreset(x, { values: { poly_mode: 1, reverb_mix: 0.5, granular_mix: 0.5, tape_enable: 1 } });
    x.ob8_note_on(48, 1);
    const seconds = 4, t0 = performance.now();
    render(x, seconds);
    const ms = performance.now() - t0;
    console.log(`8-voice unison + FX + ToTape9: ${(seconds * 1000 / ms).toFixed(1)}x real time`);
    check(ms < seconds * 1000 / 2, 'slower than 2x real time');
}

// ToTape9: enabling tape must color the signal, stay bounded by ClipOnly3, and decay cleanly.
{
    const runTape = (overrides) => {
        const x = createEngine();
        loadPreset(x, { values: { poly_mode: 1, master_gain: 6, ...overrides } });
        for (const n of [48, 55, 60, 64]) x.ob8_note_on(n, 1);
        const held = render(x, 1.0);
        for (const n of [48, 55, 60, 64]) x.ob8_note_off(n);
        render(x, 6);
        const tail = render(x, 0.5);
        return { held, tail };
    };
    const bypass = runTape({ tape_enable: 0 });
    const hot    = runTape({ tape_enable: 1, tape_input: 0.9, tape_flutter: 0.6, tape_bias: 0.7, tape_head_bump: 0.7 });
    console.log(`ToTape9 hot: peak ${hot.held.peak.toFixed(3)} (bypass ${bypass.held.peak.toFixed(3)})  tail ${hot.tail.peak.toExponential(1)}`);
    check(hot.held.finite && hot.tail.finite, 'ToTape9 produced non-finite output');
    check(hot.held.rms > 1e-3, 'ToTape9 produced silence');
    check(hot.held.peak <= 0.95, 'ToTape9 ClipOnly3 failed to bound hot output');
    check(hot.tail.peak < 1e-3, 'ToTape9 tail did not decay to silence');

    // Bypassing mid-note, waiting for silence, and re-enabling must not leak stale tape audio.
    const x = createEngine();
    loadPreset(x, { values: { tape_enable: 1, tape_flutter: 0.9, tape_head_bump: 0.8 } });
    x.ob8_note_on(60, 1);
    render(x, 0.5);
    const tapeIdx = PARAMS.findIndex((p) => p.id === 'tape_enable');
    x.ob8_set_param(tapeIdx, 0);
    x.ob8_note_off(60);
    render(x, 6);
    x.ob8_set_param(tapeIdx, 1);
    const reenabled = render(x, 0.5);
    check(reenabled.peak < 1e-5, `ToTape9 leaked stale audio on re-enable (${reenabled.peak})`);
}

console.log(failures === 0 ? 'OK' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
