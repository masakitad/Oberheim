// Web MIDI input. Mirrors OB8Processor::handleMidiEvent: notes, pitch bend,
// aftertouch and CC 1 / 7 / 11 / 64 / 71-77 / 120 / 123. (One difference:
// CC 120 silences immediately here; the native build treats it like CC 123.)
import { paramById, fromNorm } from './store.js';

// CCs that drive a panel parameter across its full range.
const CC_TO_PARAM = {
    71: 'resonance',
    72: 'amp_r',
    73: 'amp_a',
    74: 'cutoff',
    75: 'amp_d',
    76: 'lfo_rate',
    77: 'mw_to_vibrato',
};

export class MidiInput {
    /*  onState ('unsupported' | 'off' | 'denied' | 'on', inputCount) */
    constructor({ engine, store, keyboard, onState }) {
        this.engine = engine;
        this.store = store;
        this.keyboard = keyboard;
        this.onState = onState;
        this.access = null;
        this.supported = typeof navigator.requestMIDIAccess === 'function';
        onState(this.supported ? 'off' : 'unsupported', 0);
    }

    /* Asks the browser for MIDI access; must be called from a user gesture. */
    async enable() {
        if (! this.supported || this.access) return;
        try {
            this.access = await navigator.requestMIDIAccess();
        } catch {
            this.onState('denied', 0);
            return;
        }
        this.access.onstatechange = () => this.attach();
        this.attach();
    }

    attach() {
        let count = 0;
        for (const input of this.access.inputs.values()) {
            input.onmidimessage = (e) => this.handle(e.data);
            if (input.state === 'connected') ++count;
        }
        this.onState('on', count);
    }

    handle(data) {
        if (! data || data.length < 2) return;
        const status = data[0] & 0xf0;
        const d1 = data[1], d2 = data[2] ?? 0;
        const { engine, keyboard } = this;

        switch (status) {
            case 0x90:
                if (d2 > 0) {
                    engine.noteOn(d1, d2 / 127);
                    keyboard.light(d1, true);
                    break;
                }
                // fall through: note-on with velocity 0 is a note-off
            case 0x80:
                engine.noteOff(d1);
                keyboard.light(d1, false);
                break;
            case 0xa0: engine.raiseAftertouch(d2 / 127); break;      // poly aftertouch
            case 0xd0: engine.aftertouch(d1 / 127); break;           // channel pressure
            case 0xe0: engine.pitchBend((((d2 << 7) | d1) - 8192) / 8192); break;
            case 0xb0: this.controller(d1, d2); break;
        }
    }

    controller(cc, value) {
        const n = value / 127;
        const { engine, store } = this;
        if (cc in CC_TO_PARAM) {
            store.set(CC_TO_PARAM[cc], fromNorm(paramById(CC_TO_PARAM[cc]), n));
            return;
        }
        switch (cc) {
            case 1:  engine.modWheel(n); break;
            case 7:  store.set('master_gain', -24 + n * 30); break;
            case 11: engine.raiseAftertouch(n); break;
            case 64: engine.sustain(value >= 64); break;
            case 120:                       // All Sound Off: cut tails too
                engine.panic();
                this.keyboard.clearLights();
                break;
            case 123:                       // All Notes Off: normal release
                engine.allNotesOff();
                this.keyboard.clearLights();
                break;
        }
    }
}
