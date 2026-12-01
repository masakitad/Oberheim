// Main-thread handle on the audio engine. Browsers only allow audio to start
// from a user gesture: main.js calls start() on the first pointer or key
// press, and notes played while the worklet is still loading are queued and
// replayed once it exists.

export class AudioEngine {
    constructor(store) {
        this.store = store;
        this.context = null;
        this.node = null;
        this.pending = [];
        this.starting = null;
        this.paused = false;          // the user switched audio off on purpose
        this.onState = () => {};      // (state, detail) for the header chip
        this.onVoices = () => {};

        // Fetch the module up front so the first key press is not held up by it.
        this.wasm = fetch(new URL('../ob8.wasm', import.meta.url)).then((r) => {
            if (! r.ok) throw new Error(`ob8.wasm: HTTP ${r.status}`);
            return r.arrayBuffer();
        });
        this.wasm.catch(() => {});    // reported when start() awaits it

        store.subscribe((_id, value, index) => this.post(['param', index, value]));
    }

    get running() { return this.context?.state === 'running'; }

    /*  Idempotent; called on every user gesture, so a context the browser
        left suspended (autoplay policy, tab switch) recovers on the next one. */
    start() {
        if (this.context) {
            if (this.context.state === 'suspended' && ! this.paused) this.context.resume();
            return this.starting;
        }
        this.starting = this.boot().catch((error) => {
            console.error(error);
            this.onState('error', error.message);
        });
        return this.starting;
    }

    async boot() {
        const Ctor = window.AudioContext ?? window.webkitAudioContext;
        if (! Ctor || ! window.AudioWorkletNode)
            throw new Error('this browser has no AudioWorklet support');

        this.onState('starting');
        this.context = new Ctor({ latencyHint: 'interactive' });
        this.context.onstatechange = () => this.reportState();
        this.context.resume();        // must be requested inside the gesture

        const [wasm] = await Promise.all([
            this.wasm,
            this.context.audioWorklet.addModule(new URL('./worklet.js', import.meta.url)),
        ]);

        this.node = new AudioWorkletNode(this.context, 'ob8', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            // Parameter changes made while loading are already in the store,
            // so the snapshot taken here supersedes any queued 'param' message.
            processorOptions: { wasm, params: Float32Array.from(this.store.values) },
        });
        this.node.port.onmessage = (e) => {
            if (e.data[0] === 'voices') this.onVoices(e.data[1]);
        };
        this.node.onprocessorerror = () => this.onState('error', 'audio processor crashed');
        this.node.connect(this.context.destination);

        this.reportState();
    }

    reportState() {
        if (! this.node) return;
        if (this.running) {
            for (const message of this.pending) this.node.port.postMessage(message);
            this.pending = [];
        }
        this.onState(this.context.state === 'running' ? 'running' : 'suspended',
                     this.context.sampleRate);
    }

    async toggle() {
        if (! this.context) return this.start();
        if (this.context.state === 'running') {
            this.panic();
            this.paused = true;
            this.pending = [];
            await this.context.suspend();
        } else {
            this.paused = false;
            await this.context.resume();
        }
    }

    /*  Parameters always go through (the engine must stay in sync even while
        suspended). Performance messages are held while the engine boots or a
        resume is in flight -- so the note that woke it still sounds and its
        note-off is not lost -- and dropped once the user has paused audio. */
    post(message) {
        if (message[0] === 'param') {
            this.node?.port.postMessage(message);
        } else if (this.node && this.running) {
            this.node.port.postMessage(message);
        } else if (this.context && ! this.paused && this.pending.length < 256) {
            this.pending.push(message);
        }
    }

    noteOn(note, velocity) { this.post(['on', note, velocity]); }
    noteOff(note)          { this.post(['off', note]); }
    allNotesOff()          { this.post(['alloff']); }
    panic()                { this.post(['panic']); }
    pitchBend(v)           { this.post(['bend', v]); }
    modWheel(v)            { this.post(['mod', v]); }
    aftertouch(v)          { this.post(['at', v]); }
    raiseAftertouch(v)     { this.post(['raiseat', v]); }
    sustain(down)          { this.post(['sustain', down]); }
}
