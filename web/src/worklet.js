// AudioWorklet side of the web build: hosts ob8.wasm on the audio thread.
// Kept free of imports so it loads in every browser's worklet scope.

class OB8Processor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const { wasm, params } = options.processorOptions;

        // The engine only touches WASI for stdio it never uses; stub it out.
        const wasi = { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0 };
        const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm),
                                                  { wasi_snapshot_preview1: wasi });
        const x = this.x = instance.exports;
        x._initialize();
        x.ob8_init(sampleRate);
        params.forEach((value, index) => x.ob8_set_param(index, value));

        this.maxBlock = x.ob8_max_block();
        this.ptrL = x.ob8_out_l();
        this.ptrR = x.ob8_out_r();
        this.buffer = null;          // memory.buffer the views below belong to
        this.blocksUntilReport = 0;
        this.lastVoices = -1;

        this.port.onmessage = (e) => this.handle(e.data);
    }

    handle(m) {
        const x = this.x;
        switch (m[0]) {
            case 'param':     x.ob8_set_param(m[1], m[2]); break;
            case 'on':        x.ob8_note_on(m[1], m[2]); break;
            case 'off':       x.ob8_note_off(m[1]); break;
            case 'alloff':    x.ob8_all_notes_off(); break;
            case 'panic':     x.ob8_panic(); break;
            case 'bend':      x.ob8_pitch_bend(m[1]); break;
            case 'mod':       x.ob8_mod_wheel(m[1]); break;
            case 'at':        x.ob8_aftertouch(m[1]); break;
            case 'raiseat':   x.ob8_raise_aftertouch(m[1]); break;
            case 'sustain':   x.ob8_sustain(m[1] ? 1 : 0); break;
        }
    }

    process(_inputs, outputs) {
        const out = outputs[0];
        const frames = out[0].length;
        const x = this.x;

        // Views die if the wasm memory grows, so rebuild them when it does.
        if (this.buffer !== x.memory.buffer) {
            this.buffer = x.memory.buffer;
            this.viewL = new Float32Array(this.buffer, this.ptrL, this.maxBlock);
            this.viewR = new Float32Array(this.buffer, this.ptrR, this.maxBlock);
        }

        for (let done = 0; done < frames; done += this.maxBlock) {
            const n = Math.min(this.maxBlock, frames - done);
            x.ob8_process(n);
            out[0].set(this.viewL.subarray(0, n), done);
            if (out.length > 1) out[1].set(this.viewR.subarray(0, n), done);
        }

        if (--this.blocksUntilReport <= 0) {
            this.blocksUntilReport = 24;                 // ~15 reports a second
            const voices = x.ob8_active_voices();
            if (voices !== this.lastVoices) {
                this.lastVoices = voices;
                this.port.postMessage(['voices', voices]);
            }
        }
        return true;
    }
}

registerProcessor('ob8', OB8Processor);
