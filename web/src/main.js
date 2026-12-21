// HAIRLINE-VIII web panel: builds the drafting sheet, wires it to the
// parameter store / audio engine, and persists the session in localStorage.
import { ParamStore, PARAMS } from './store.js';
import { AudioEngine } from './audio.js';
import { Keyboard } from './keyboard.js';
import { MidiInput } from './midi.js';
import { Sense } from './sense.js';
import { el, knobUnit, choiceUnit, toggleUnit, waveUnit, selectFor, lineButton } from './controls.js';
import { createFactoryBank, normaliseBank, bankToXml, bankFromXml,
         NUM_BANKS, PATCHES_PER_BANK } from './bank.js';

const SESSION_KEY = 'ob8web.session.v1';
const BANK_KEY = 'ob8web.bank.v1';

// ---- Session state -----------------------------------------------------------
const store = new ParamStore();
const session = {
    bank: createFactoryBank(),
    currentBank: 0,
    currentProgram: 1,            // OB Brass: identical to the power-on defaults
    patchName: 'OB Brass',
    octave: 3,
};

/*  Stored under two keys so that tabs do not clobber each other's patches:
    the session (panel state, written on every tweak) and the bank (written
    only by STORE / LOAD BANK, and synced between tabs via 'storage' events). */
function readStored(key) {
    try {
        const value = JSON.parse(localStorage.getItem(key) ?? 'null');
        return value && typeof value === 'object' ? value : null;
    } catch {
        return null;              // storage blocked or corrupt: start fresh
    }
}

function restoreSession() {
    const savedBank = readStored(BANK_KEY);
    if (savedBank) session.bank = normaliseBank(savedBank);

    const saved = readStored(SESSION_KEY);
    if (! saved) return;
    const int = (v, lo, hi, fallback) =>
        Number.isInteger(v) && v >= lo && v <= hi ? v : fallback;
    session.currentBank = int(saved.currentBank, 0, NUM_BANKS - 1, session.currentBank);
    session.currentProgram = int(saved.currentProgram, 0, PATCHES_PER_BANK - 1, session.currentProgram);
    session.octave = int(saved.octave, 0, 7, session.octave);
    if (typeof saved.patchName === 'string') session.patchName = saved.patchName;
    if (saved.params && typeof saved.params === 'object')
        store.loadPatch(saved.params, []);
}

function writeSession() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    try {
        localStorage.setItem(SESSION_KEY, JSON.stringify({
            // Never the values a hand gesture is holding at this moment.
            params: { ...store.snapshot(), ...sense.baseline() },
            currentBank: session.currentBank,
            currentProgram: session.currentProgram,
            patchName: session.patchName,
            octave: session.octave,
        }));
    } catch {
        // Private mode / quota: the synth still works, it just won't remember.
    }
}

/* Debounced: knob drags fire many changes a second. */
let saveTimer = 0;
function saveSession() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(writeSession, 300);
}

/* Written at once; returns false if the browser refused to store it. */
function saveBank() {
    try {
        localStorage.setItem(BANK_KEY, JSON.stringify(session.bank));
        return true;
    } catch {
        return false;
    }
}

// Do not lose the last tweak when the page is closed inside the debounce.
// (`sense` is created further down; this only runs when the page goes away.)
window.addEventListener('pagehide', () => {
    if (sense.active) sense.stop();   // hand the gesture-driven knobs back first
    if (saveTimer) writeSession();
});

// Another tab stored a patch or loaded a bank: adopt it.
window.addEventListener('storage', (e) => {
    if (e.key !== BANK_KEY || ! e.newValue) return;
    const bank = readStored(BANK_KEY);
    if (! bank) return;
    session.bank = normaliseBank(bank);
    refreshBankUi();
});

restoreSession();
store.subscribe(saveSession);

const engine = new AudioEngine(store);

// ---- Panel layout (handoff §7 + the native FX row) ---------------------------
const knob = (id, label, options) => knobUnit(store, id, label, options);
const big = (id, label) => knobUnit(store, id, label, { size: 'l' });
const choice = (id, label, options) => choiceUnit(store, id, label, options);
const toggle = (id, label) => toggleUnit(store, id, label);
const VCO_WAVES = ['saw', 'pulse'];
const LFO_WAVES = ['tri', 'square', 'saw', 'sawdown', 'sh'];

const bankSelect = el('select', { class: 'field', 'aria-label': 'Bank' });
const programSelect = el('select', { class: 'field', 'aria-label': 'Program' });
const nameInput = el('input', { class: 'field', type: 'text', maxlength: '32',
                                spellcheck: 'false', 'aria-label': 'Patch name' });
const fileInput = el('input', { type: 'file', accept: '.ob8bank,.xml,application/xml', hidden: '' });
const bankStatus = el('div', { class: 'bank-status', role: 'status' });

function patchBankBody() {
    const field = (label, control, cls) =>
        el('label', { class: `inline-field ${cls}` }, el('span', { class: 'unit-label', text: label }), control);
    return [
        el('div', { class: 'bank-fields' },
            field('BANK', bankSelect, 'f-bank'),
            field('PROGRAM', programSelect, 'f-program'),
            field('NAME', nameInput, 'f-name')),
        el('div', { class: 'bank-buttons' },
            lineButton('Store', storePatch),
            lineButton('Recall', () => recallPatch()),
            lineButton('Save Bank', saveBankFile),
            lineButton('Load Bank', () => fileInput.click())),
        bankStatus,
        fileInput,
    ];
}

/* [title, flex-grow weight, ...rows]; each row is a list of units. */
const BANDS = [
    [
        ['VCO 1', 1.45, [
            waveUnit(store, 'vco1_wave', 'WAVE', VCO_WAVES, { widthParam: 'vco1_pw' }),
            choice('vco1_octave', 'OCT'), big('vco1_pw', 'PW')]],
        ['VCO 2', 1.65, [
            waveUnit(store, 'vco2_wave', 'WAVE', VCO_WAVES, { widthParam: 'vco2_pw' }),
            choice('vco2_octave', 'OCT'), big('vco2_pw', 'PW'), big('vco2_detune', 'DETUNE')]],
        ['X-MOD / SYNC', 0.80, [knob('xmod', 'X-MOD'), toggle('sync', 'SYNC')]],
        ['MIXER', 1.10, [knob('mix_vco1', 'VCO 1'), knob('mix_vco2', 'VCO 2'), knob('mix_noise', 'NOISE')]],
        ['FILTER', 1.70,                    // 3 x 2, as in the native editor
            [big('cutoff', 'CUTOFF'), big('resonance', 'RES'), big('env_amount', 'ENV')],
            [knob('lfo_to_vcf', 'LFO'), knob('kbd_track', 'KBD'), choice('slope', 'SLOPE')]],
        ['FILTER ENV', 1.30, [knob('filt_a', 'A'), knob('filt_d', 'D'), knob('filt_s', 'S'), knob('filt_r', 'R')]],
    ],
    [
        ['AMP ENV', 1.30, [knob('amp_a', 'A'), knob('amp_d', 'D'), knob('amp_s', 'S'), knob('amp_r', 'R')]],
        ['LFO', 1.95, [
            waveUnit(store, 'lfo_shape', 'SHAPE', LFO_WAVES), knob('lfo_rate', 'RATE'),
            knob('lfo_to_vco1', '→ VCO 1'), knob('lfo_to_vco2', '→ VCO 2'), knob('lfo_to_pwm', '→ PWM')]],
        ['VELOCITY', 0.95, [big('vel_to_vca', '→ VCA'), big('vel_to_vcf', '→ VCF')]],
        ['VOICE', 2.00, [
            choice('poly_mode', 'MODE'), knob('unison_detune', 'UNI·DET'), knob('drift_depth', 'DRIFT'),
            knob('master_gain', 'VOLUME'), knob('master_tune', 'TUNE'), knob('bend_range', 'BEND'),
            knob('glide', 'GLIDE'), toggle('hold', 'HOLD'), toggle('amp_release_inf', 'REL ∞')]],
    ],
    [
        ['PAGE 2 · ENVELOPE & AT/MW', 2.05,
            [knob('env_to_vco1', 'FE→V1'), knob('env_to_vco2', 'FE→V2'), knob('env_to_pwm', 'FE→PW'),
             knob('at_to_vcf', 'AT→VCF'), knob('at_to_lfo', 'AT→LFO')],
            [knob('at_to_vca', 'AT→VCA'), knob('mw_to_vcf', 'MW→VCF'), knob('mw_to_lfo', 'MW→LFO'),
             knob('mw_to_vibrato', 'MW→VIB'), toggle('lfo_key_sync', 'KEY SYN')]],
        ['SPLIT / DOUBLE', 1.00,
            [knob('split_point', 'SPLIT'), choice('split_octave', 'S OCT')],
            [knob('split_detune', 'S DET'), knob('double_detune', 'D DET')]],
        ['PATCH BANK', 1.55, patchBankBody],
    ],
    [
        ['DELAY', 6, [
            knob('delay_time_l', 'TIME L'), knob('delay_time_r', 'TIME R'), knob('delay_feedback', 'FBK'),
            knob('delay_cross', 'CROSS'), knob('delay_damping', 'DAMP'), knob('delay_mix', 'MIX')]],
        ['REVERB', 7, [
            knob('reverb_size', 'SIZE'), knob('reverb_decay', 'DECAY'), knob('reverb_damping', 'DAMP'),
            knob('reverb_predelay', 'PRE-DLY'), knob('reverb_modulation', 'MOD'),
            knob('reverb_width', 'WIDTH'), knob('reverb_mix', 'MIX')]],
    ],
    [
        ['GRANULAR', 7, [
            knob('granular_size', 'SIZE'), knob('granular_density', 'DENS'), knob('granular_scatter', 'SCAT'),
            knob('granular_pitch', 'PITCH'), knob('granular_spread', 'SPREAD'),
            knob('granular_feedback', 'FBK'), knob('granular_mix', 'MIX')]],
        ['ANALOG TAPE · TOTAPE9', 10, [
            toggle('tape_enable', 'ON'), knob('tape_input', 'INPUT'), knob('tape_tilt', 'TILT'),
            knob('tape_shape', 'SHAPE'), knob('tape_flutter', 'FLUT'), knob('tape_flut_speed', 'F·SPD'),
            knob('tape_bias', 'BIAS'), knob('tape_head_bump', 'BUMP'), knob('tape_head_freq', 'H·FRQ'),
            knob('tape_output', 'OUT')]],
    ],
];

function buildBands() {
    let index = 0;
    return BANDS.map((cells) => el('div', { class: 'band' }, ...cells.map(([title, flex, ...rows]) => {
        const body = typeof rows[0] === 'function'
            ? rows[0]()
            : rows.map((units) => el('div', { class: 'knob-row' }, ...units));
        return el('section', { class: 'cell', style: `flex-grow:${flex}`, 'aria-label': title },
            el('h2', { class: 'cell-title' },
                el('span', { class: 'cell-index', text: String(++index).padStart(2, '0') }),
                el('span', { text: title })),
            ...body);
    })));
}

function buildMacros() {
    const macro = (id, label, caption) => el('div', { class: 'macro' },
        knobUnit(store, id, label, { size: 'xl' }),
        el('div', { class: 'macro-caption', text: caption }));
    return el('div', { class: 'macros' },
        macro('macro_tone', 'TONE', 'cutoff · envelope · resonance'),
        macro('macro_motion', 'MOTION', 'lfo · vibrato · drift · pwm'),
        macro('macro_space', 'SPACE', 'reverb · delay'));
}

// ---- Patch bank ---------------------------------------------------------------
const currentSlot = () => session.bank.banks[session.currentBank][session.currentProgram];
const presetStrip = el('div', { class: 'presets', role: 'group', 'aria-label': 'Programs' });

function flashStatus(text) {
    bankStatus.textContent = text;
    clearTimeout(flashStatus.timer);
    flashStatus.timer = setTimeout(() => { bankStatus.textContent = ''; }, 4000);
}

function refreshBankUi() {
    bankSelect.replaceChildren(...session.bank.banks.map((_, b) =>
        el('option', { value: b, text: `Bank ${b + 1}` })));
    bankSelect.value = String(session.currentBank);

    const slots = session.bank.banks[session.currentBank];
    programSelect.replaceChildren(...slots.map((slot, p) =>
        el('option', { value: p, text: `${p + 1} · ${slot.name}` })));
    programSelect.value = String(session.currentProgram);

    presetStrip.replaceChildren(
        el('div', { class: 'presets-title', text: `BANK ${session.currentBank + 1}` }),
        ...slots.map((slot, p) => el('button', {
            type: 'button',
            class: 'preset' + (slot.values ? '' : ' empty'),
            'aria-pressed': p === session.currentProgram ? 'true' : 'false',
            title: slot.values ? `Recall ${slot.name}` : 'Empty slot',
            onclick: () => { session.currentProgram = p; recallPatch(); refreshBankUi(); saveSession(); },
        },
            el('span', { class: 'preset-num', text: String(p + 1).padStart(2, '0') }),
            el('span', { text: slot.name }))));
}

function storePatch() {
    const name = nameInput.value.trim() || 'User Patch';
    session.patchName = name;
    session.bank.banks[session.currentBank][session.currentProgram] = { name, values: store.snapshot() };
    nameInput.value = name;
    refreshBankUi();
    saveSession();
    const where = `${session.currentBank + 1}-${session.currentProgram + 1}`;
    flashStatus(saveBank() ? `stored to ${where}`
                           : `stored to ${where} for this visit only (browser storage unavailable)`);
}

function recallPatch() {
    const slot = currentSlot();
    if (! slot.values) { flashStatus('empty slot'); return; }
    engine.allNotesOff();
    store.loadPatch(slot.values);
    sense.patchLoaded();
    session.patchName = slot.name;
    nameInput.value = slot.name;
    saveSession();
}

function saveBankFile() {
    const url = URL.createObjectURL(new Blob([bankToXml(session.bank)], { type: 'application/xml' }));
    const link = el('a', { href: url, download: `${session.bank.name || 'OB-8 Bank'}.ob8bank` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadBankFile(file) {
    try {
        session.bank = bankFromXml(await file.text());
    } catch (error) {
        flashStatus(`load failed: ${error.message}`);
        return;
    }
    refreshBankUi();
    flashStatus(saveBank() ? `loaded ${file.name}`
                           : `loaded ${file.name} for this visit only (browser storage unavailable)`);
}

bankSelect.addEventListener('change', () => {
    session.currentBank = Number(bankSelect.value);
    refreshBankUi();
    saveSession();
});
programSelect.addEventListener('change', () => {
    session.currentProgram = Number(programSelect.value);
    refreshBankUi();
    saveSession();
});
fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) loadBankFile(fileInput.files[0]);
    fileInput.value = '';
});

// ---- Header -------------------------------------------------------------------
const audioChip = el('button', { class: 'chip', type: 'button', onclick: () => engine.toggle() });
const midiChip = el('button', { class: 'chip', type: 'button' });
const senseChip = el('button', { class: 'chip', type: 'button',
                                 title: 'Play the sound with your hands in front of the camera' });
const voicesChip = el('div', { class: 'chip chip-static', 'aria-label': 'Active voices' });
const voiceDots = Array.from({ length: 8 }, () => el('i'));
voicesChip.append(el('span', { text: 'VOICES' }), el('span', { class: 'voice-dots' }, ...voiceDots));

function setChip(chip, label, state, on) {
    chip.replaceChildren(el('span', { text: label }), el('b', { text: state }));
    chip.classList.toggle('on', !! on);
}

engine.onState = (state, detail) => {
    const text = {
        starting: 'starting…',
        running: `${(detail / 1000).toFixed(1)} kHz`,
        suspended: 'paused',
        error: 'error',
    }[state];
    setChip(audioChip, 'AUDIO', text, state === 'running');
    audioChip.title = state === 'error' ? String(detail) : 'Toggle audio';
    if (state !== 'running') engine.onVoices(0);
};
engine.onVoices = (count) => voiceDots.forEach((dot, i) => dot.classList.toggle('on', i < count));
setChip(audioChip, 'AUDIO', 'click or play to start', false);

function buildHeader() {
    return el('header', { class: 'sheet-header' },
        el('div', { class: 'brand' },
            el('h1', { class: 'wordmark', text: 'HAIRLINE-VIII' }),
            el('div', { class: 'series', text: 'NO. 0427 · REV. C · WEB CUT' }),
            el('div', { class: 'tagline', text: 'eight-voice polyphonic · drafted at 1:1' })),
        el('div', { class: 'header-tools' },
            voicesChip, audioChip, midiChip, senseChip,
            el('button', { class: 'chip', type: 'button', text: 'PANIC', title: 'Silence everything',
                           onclick: () => { engine.panic(); keyboard.clearLights(); } }),
            el('label', { class: 'view-select' },
                el('span', { text: 'VIEW' }), selectFor(store, 'view_mode'))));
}

function buildTitleBlock() {
    const now = new Date();
    const cells = [
        ['TITLE', 'HAIRLINE-VIII', 2], ['SERIES', 'No. 0427 · rev. C', 2], ['SCALE', '1 : 1', 1],
        ['SHEET', '01 / 01', 1], ['REV', 'C', 1],
        ['DATE', `${now.getFullYear()}·${String(now.getMonth() + 1).padStart(2, '0')}`, 1],
    ];
    return el('footer', { class: 'title-block' }, ...cells.map(([label, value, flex]) =>
        el('div', { class: 'tb-cell', style: `flex-grow:${flex}` },
            el('div', { class: 'tb-label', text: label }),
            el('div', { class: 'tb-value', text: value }))));
}

// ---- Assemble -----------------------------------------------------------------
const keyboard = new Keyboard({
    octave: session.octave,
    noteOn: (note, velocity) => engine.noteOn(note, velocity),
    noteOff: (note) => engine.noteOff(note),
    onOctave: (octave) => { session.octave = octave; saveSession(); },
});

const midi = new MidiInput({
    engine, store, keyboard,
    onState: (state, count) => {
        const text = {
            unsupported: 'not available',
            off: 'click to enable',
            denied: 'blocked',
            on: count === 0 ? 'no inputs' : `${count} input${count > 1 ? 's' : ''}`,
        }[state];
        setChip(midiChip, 'MIDI', text, state === 'on' && count > 0);
        midiChip.disabled = state === 'unsupported';
    },
});
midiChip.addEventListener('click', () => midi.enable());

const sense = new Sense({
    engine, store, keyboard,
    onState: (state, text) => setChip(senseChip, 'SENSE', state === 'off' ? 'camera off' : text, state === 'on'),
});
setChip(senseChip, 'SENSE', 'camera off', false);
senseChip.addEventListener('click', () => sense.toggle());

const sheet = document.getElementById('sheet');
const full = el('div', { class: 'view-full' }, ...buildBands());
const simple = el('div', { class: 'view-simple' }, buildMacros());
sheet.append(
    buildHeader(), sense.element, full, simple, presetStrip,
    el('div', { class: 'kbd-band' }, keyboard.element),
    buildTitleBlock());

function applyViewMode() {
    sheet.dataset.view = store.get('view_mode') === 1 ? 'simple' : 'full';
}
store.subscribe((id) => { if (id === 'view_mode') applyViewMode(); });
applyViewMode();

nameInput.value = session.patchName;
nameInput.addEventListener('input', () => { session.patchName = nameInput.value; saveSession(); });
refreshBankUi();

// Browsers require a gesture before audio may start (and may re-suspend it
// later), so every gesture nudges the engine; start() is a no-op once running.
// Touch only counts as a gesture when the finger lifts, hence pointerup/click.
for (const type of ['pointerdown', 'pointerup', 'click', 'keydown'])
    window.addEventListener(type, () => engine.start(), { capture: true });

// Debug / scripting handle (also used by the browser test).
window.ob8 = { store, engine, session, keyboard, sense, PARAMS };
