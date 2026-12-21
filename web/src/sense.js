// SENSE: play the sound with your hands in front of the camera.
// The camera picture is analysed in this browser (MediaPipe hand tracking,
// loaded on demand from a CDN the first time the camera is switched on); no
// image ever leaves the machine. gesture.js turns the hand landmarks into
// 0..1 "senses" and those into parameter changes, written through the normal
// parameter store so the knobs on the panel follow along.
import { el, lineButton } from './controls.js';
import { GestureTracker, SENSES, SENSE_PARAMS, measureHand } from './gesture.js';

const VISION_VERSION = '0.10.14';
const VISION_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

// Bones of the 21-point hand, for the overlay drawing.
const BONES = [
    [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

// A chord to play while both hands are busy in the air (C minor 9).
const CHORD = [36, 43, 51, 55, 58, 62];
const ARP_STEP_MS = 190;
const SOURCES = ['OFF', 'DRONE', 'ARP'];

const ERRORS = {
    NotAllowedError: 'camera blocked — allow it in the browser and try again',
    NotFoundError: 'no camera found',
    NotReadableError: 'camera is in use by another app',
    OverconstrainedError: 'no camera found',
};

export class Sense {
    /* onState (state, text): 'off' | 'starting' | 'on' | 'error', for the header chip. */
    constructor({ store, engine, keyboard, onState = () => {} }) {
        this.store = store;
        this.engine = engine;
        this.keyboard = keyboard;
        this.onState = onState;

        this.active = false;
        this.run = 0;                 // bumped by every start and stop; stale starts give up
        this.stream = null;
        this.landmarker = null;
        this.tracker = new GestureTracker();
        this.enabled = Object.fromEntries(SENSES.map((s) => [s.id, true]));
        this.saved = null;            // parameter values to give back on stop
        this.writing = false;
        this.lastTime = 0;
        this.lastVideoTime = -1;
        this.source = 0;
        this.held = [];
        this.arpTimer = 0;
        this.arpStep = 0;

        // Anything else that moves one of our parameters (a knob, a recalled
        // patch) becomes the new value to return to.
        store.subscribe((id, value) => {
            if (this.saved && ! this.writing && id in this.saved) this.saved[id] = value;
        });

        this.build();
    }

    // ---- Panel ---------------------------------------------------------------
    build() {
        this.video = el('video', { class: 'sense-video', playsinline: '', muted: '' });
        this.video.muted = true;
        this.canvas = el('canvas', { class: 'sense-overlay' });
        this.status = el('div', { class: 'sense-status', role: 'status' });
        this.stage = el('div', { class: 'sense-stage' }, this.video, this.canvas, this.status);

        this.rows = SENSES.map((sense) => {
            const fill = el('i');
            const toggle = el('button', {
                class: 'sense-toggle on', type: 'button', 'aria-pressed': 'true',
                title: `${sense.label} → ${sense.target}`,
                onclick: () => this.setEnabled(sense.id, ! this.enabled[sense.id]),
            });
            const row = el('div', { class: 'sense-row' },
                toggle,
                el('div', { class: 'sense-text' },
                    el('div', { class: 'sense-name' },
                        el('span', { text: sense.label }),
                        el('b', { text: `→ ${sense.target}` })),
                    el('div', { class: 'sense-hint', text: sense.hint }),
                    el('div', { class: 'sense-meter' }, fill)));
            return { sense, row, fill, toggle };
        });

        this.sourceSelect = el('select', { class: 'field', 'aria-label': 'Sound source' },
            ...SOURCES.map((name, i) => el('option', { value: String(i), text: name })));
        this.sourceSelect.addEventListener('change', () => this.setSource(Number(this.sourceSelect.value)));

        this.element = el('section', { class: 'view-sense', 'aria-label': 'Sense: camera control' },
            this.stage,
            el('div', { class: 'sense-side' },
                el('h2', { class: 'cell-title' },
                    el('span', { class: 'cell-index', text: '00' }), el('span', { text: 'SENSE' })),
                ...this.rows.map((r) => r.row),
                el('label', { class: 'sense-source' },
                    el('span', { text: 'HANDS-FREE NOTES' }), this.sourceSelect),
                el('div', { class: 'sense-buttons' },
                    lineButton('Full screen', () => this.fullscreen()),
                    lineButton('Stop camera', () => this.stop())),
                el('p', { class: 'sense-note',
                          text: 'The picture is analysed inside this browser and is never uploaded or recorded.' })));
    }

    setStatus(text) {
        this.status.textContent = text;
        this.status.hidden = ! text;
    }

    // ---- Camera ---------------------------------------------------------------
    async toggle() { return this.active ? this.stop() : this.start(); }

    async start() {
        if (this.active) return;
        this.active = true;
        // A start that is stopped (and maybe restarted) while it waits for the
        // camera or the model must not carry on: `current ()` tells it.
        const run = ++this.run;
        const current = () => this.active && run === this.run;
        this.element.dataset.on = '';
        this.onState('starting', 'starting…');
        this.setStatus('asking for the camera…');
        try {
            if (! navigator.mediaDevices?.getUserMedia)
                throw new Error('this browser cannot open a camera (HTTPS is required)');
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
            });
            if (! current()) { stream.getTracks().forEach((t) => t.stop()); return; }
            this.stream = stream;
            this.video.srcObject = stream;
            await this.video.play();
            if (! current()) return;              // shutdown already released the stream

            this.setStatus('loading hand tracking…');
            this.loadingLandmarker ??= this.loadLandmarker();
            this.landmarker = await this.loadingLandmarker;
            if (! current()) return;
        } catch (error) {
            if (! current()) return;              // e.g. play() interrupted by a stop
            this.loadingLandmarker = null;        // let the next start retry the download
            console.error(error);
            const text = ERRORS[error?.name] ?? error?.message ?? 'camera failed';
            this.shutdown();
            this.element.dataset.on = '';         // keep the panel up to show why
            this.setStatus(text);
            this.onState('error', 'error');
            return;
        }

        this.saved = Object.fromEntries(SENSE_PARAMS.map((id) => [id, this.store.get(id)]));
        this.tracker = new GestureTracker();
        this.lastTime = 0;
        this.lastVideoTime = -1;
        this.setStatus('show your hands');
        this.onState('on', 'on');
        this.setSource(this.source);
        this.schedule();
    }

    async loadLandmarker() {
        const { FilesetResolver, HandLandmarker } = await import(`${VISION_BASE}/vision_bundle.mjs`);
        const files = await FilesetResolver.forVisionTasks(`${VISION_BASE}/wasm`);
        const create = (delegate) => HandLandmarker.createFromOptions(files, {
            baseOptions: { modelAssetPath: MODEL_URL, delegate },
            runningMode: 'VIDEO',
            numHands: 2,
        });
        try {
            return await create('GPU');
        } catch {
            return create('CPU');                 // no WebGL: slower but works
        }
    }

    schedule() {
        if (! this.active) return;
        if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(() => this.frame());
        else requestAnimationFrame(() => this.frame());
    }

    frame() {
        if (! this.active || ! this.landmarker) return;
        const now = performance.now();
        if (this.video.readyState >= 2 && this.video.currentTime !== this.lastVideoTime) {
            this.lastVideoTime = this.video.currentTime;
            let hands = [];
            try {
                hands = this.landmarker.detectForVideo(this.video, now).landmarks ?? [];
            } catch (error) {
                console.error(error);
            }
            const dt = this.lastTime ? (now - this.lastTime) / 1000 : 0;
            this.lastTime = now;
            this.feed(hands, dt);
        }
        this.schedule();
    }

    /*  One frame of hand landmarks -> sound. Public so that a test (or another
        tracker) can drive the panel without a camera. */
    feed(hands, dt) {
        const aspect = (this.video.videoWidth || 4) / (this.video.videoHeight || 3);
        const values = this.tracker.update(hands.map((points) => measureHand(points, aspect)), dt);

        if (this.saved) {
            this.writing = true;
            for (const { sense } of this.rows) {
                if (! this.enabled[sense.id]) continue;
                for (const [id, value] of Object.entries(sense.apply(values[sense.id])))
                    this.store.set(id, value);
            }
            this.writing = false;
        }

        for (const { sense, fill } of this.rows)
            fill.style.width = `${(this.enabled[sense.id] ? values[sense.id] : 0) * 100}%`;
        if (this.saved) this.setStatus(this.tracker.present ? '' : 'show your hands');
        this.draw(hands);
    }

    draw(hands) {
        const { canvas, video } = this;
        const w = video.videoWidth || 640, h = video.videoHeight || 480;
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        const g = canvas.getContext('2d');
        g.clearRect(0, 0, w, h);
        g.lineWidth = Math.max(1.5, w / 320);
        g.strokeStyle = '#1a2538';
        g.fillStyle = '#a23a1a';
        for (const points of hands) {
            g.beginPath();
            for (const [a, b] of BONES) {
                g.moveTo(points[a].x * w, points[a].y * h);
                g.lineTo(points[b].x * w, points[b].y * h);
            }
            g.stroke();
            for (const p of points) {
                g.beginPath();
                g.arc(p.x * w, p.y * h, g.lineWidth * 1.6, 0, Math.PI * 2);
                g.fill();
            }
        }
    }

    setEnabled(id, on) {
        this.enabled[id] = on;
        const row = this.rows.find((r) => r.sense.id === id);
        row.toggle.classList.toggle('on', on);
        row.toggle.setAttribute('aria-pressed', String(on));
        if (! on) this.restore(Object.keys(row.sense.apply(0)));
    }

    /*  The store only reports changes, so a recalled patch whose value happens
        to equal what a gesture had already written would go unnoticed. main.js
        calls patchLoaded () after a recall: everything now in the store is the
        patch, so all of it becomes the state to return to. */
    patchLoaded() {
        if (! this.saved) return;
        for (const id of SENSE_PARAMS) this.saved[id] = this.store.get(id);
        this.setSource(this.source);              // the recall released every note
    }

    /* The gesture-driven parameters as they would be with the camera off. */
    baseline() { return this.saved ? { ...this.saved } : {}; }

    /* Put parameters back to what they were before the hands took over. */
    restore(ids) {
        if (! this.saved) return;
        this.writing = true;
        for (const id of ids) this.store.set(id, this.saved[id]);
        this.writing = false;
    }

    // ---- Hands-free notes -------------------------------------------------------
    setSource(index) {
        this.source = index;
        this.sourceSelect.value = String(index);
        this.stopNotes();
        if (! this.saved) return;                 // sounds only while the camera runs
        if (index === 1) {
            for (const note of CHORD) this.play(note, 0.6);
        } else if (index === 2) {
            this.arpStep = 0;
            const tick = () => {
                this.release();
                // Up through the chord, then back down.
                const n = CHORD.length, i = this.arpStep++ % (2 * n - 2);
                this.play(CHORD[i < n ? i : 2 * n - 2 - i] + 12, 0.7);
            };
            tick();
            this.arpTimer = setInterval(tick, ARP_STEP_MS);
        }
    }

    play(note, velocity) {
        this.held.push(note);
        this.keyboard.light(note, true);
        this.engine.noteOn(note, velocity);
    }

    /* Let go of the notes that are sounding (the arpeggio keeps running). */
    release() {
        for (const note of this.held) {
            this.keyboard.light(note, false);
            this.engine.noteOff(note);
        }
        this.held = [];
    }

    stopNotes() {
        clearInterval(this.arpTimer);
        this.arpTimer = 0;
        this.release();
    }

    // ---- Stop -------------------------------------------------------------------
    shutdown() {
        this.active = false;
        ++this.run;
        this.stopNotes();
        this.restore(SENSE_PARAMS);
        this.saved = null;
        this.stream?.getTracks().forEach((track) => track.stop());
        this.stream = null;
        this.video.srcObject = null;
        this.canvas.getContext('2d').clearRect(0, 0, this.canvas.width, this.canvas.height);
        for (const { fill } of this.rows) fill.style.width = '0%';
        if (document.fullscreenElement === this.stage) document.exitFullscreen?.();
        delete this.element.dataset.on;
    }

    stop() {
        this.shutdown();
        this.setStatus('');
        this.onState('off', 'off');
    }

    fullscreen() {
        if (document.fullscreenElement) document.exitFullscreen?.();
        else (this.stage.requestFullscreen ?? this.stage.webkitRequestFullscreen)?.call(this.stage);
    }
}
