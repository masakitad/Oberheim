// Hand gestures -> sound. Pure maths, no DOM and no camera: takes the 21-point
// hand landmarks the tracker reports (x, y in 0..1 of the image) and turns
// them into a handful of 0..1 "senses", then into synth parameters.
// sense.js feeds it from the camera; tools/test-gesture.mjs checks it offline.

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const lerp = (v, a, b) => a + v * (b - a);
/* 0 below lo, 1 above hi, linear in between. */
const span = (v, lo, hi) => clamp01((v - lo) / (hi - lo));

// MediaPipe hand landmark indices.
const WRIST = 0, THUMB_TIP = 4, INDEX_TIP = 8, MIDDLE_MCP = 9;
const FINGER_TIPS = [8, 12, 16, 20];
const ALL_TIPS = [4, 8, 12, 16, 20];
const PALM = [0, 5, 9, 13, 17];

/*  One hand -> { x, y, open, pinch }.
    Distances are divided by the palm length (wrist to middle knuckle), so the
    reading does not change as the hand moves towards or away from the camera.
    `aspect` is image width / height: landmarks are normalised per axis, and
    without it a hand would measure differently when rotated. */
export function measureHand(points, aspect = 4 / 3) {
    if (! points || points.length < 21) return null;
    const dist = (a, b) => Math.hypot((points[a].x - points[b].x) * aspect, points[a].y - points[b].y);
    const palm = dist(WRIST, MIDDLE_MCP);
    if (! (palm > 1e-6)) return null;

    // Fingers stretched out: fingertips far from the wrist (fist ~1.0, flat hand ~1.9).
    const reach = FINGER_TIPS.reduce((sum, tip) => sum + dist(tip, WRIST), 0) / FINGER_TIPS.length / palm;
    // Fingers fanned apart: neighbouring fingertips far from each other.
    let gaps = 0;
    for (let i = 1; i < ALL_TIPS.length; ++i) gaps += dist(ALL_TIPS[i - 1], ALL_TIPS[i]);
    const fan = gaps / (ALL_TIPS.length - 1) / palm;

    const stretched = span(reach, 1.15, 1.8);
    const fanned = span(fan, 0.3, 0.68);

    let x = 0, y = 0;
    for (const i of PALM) { x += points[i].x; y += points[i].y; }

    return {
        x: x / PALM.length,
        y: y / PALM.length,
        // A flat hand with closed fingers only gets part of the way: it takes
        // a wide-open, spread hand to reach 1.
        open: stretched * (0.35 + 0.65 * fanned),
        // Thumb and index tip touching = 1. Only counts on a hand that is not a fist.
        pinch: (1 - span(dist(THUMB_TIP, INDEX_TIP) / palm, 0.12, 0.7)) * span(reach, 1.2, 1.5),
    };
}

/*  The senses, each 0..1, and what they play. `apply (v)` returns
    { parameter id: value }. */
export const SENSES = [
    {
        id: 'open', label: 'OPEN HAND', hint: 'spread your fingers wide',
        target: 'stereo delay',
        apply: (v) => ({
            delay_mix: v * 0.6,
            delay_feedback: lerp(v, 0.2, 0.68),
            delay_cross: lerp(v, 0.3, 0.85),        // wider = more ping-pong
        }),
    },
    {
        id: 'height', label: 'HEIGHT', hint: 'raise or lower your hand',
        target: 'filter cutoff',
        apply: (v) => ({ cutoff: 110 * Math.pow(130, v) }),      // 110 Hz .. 14.3 kHz, log
    },
    {
        id: 'pinch', label: 'PINCH', hint: 'touch thumb and index finger',
        target: 'resonance',
        apply: (v) => ({ resonance: v * 0.8 }),
    },
    {
        id: 'apart', label: 'TWO HANDS', hint: 'move both hands apart',
        target: 'reverb',
        apply: (v) => ({
            reverb_mix: v * 0.6,
            reverb_decay: lerp(v, 0.4, 0.88),
            reverb_width: v,
        }),
    },
    {
        id: 'motion', label: 'MOTION', hint: 'wave or shake',
        target: 'filter wobble',
        apply: (v) => ({ lfo_to_vcf: v * 0.45, lfo_rate: lerp(v, 0.6, 2.2) }),
    },
];

/* Every parameter the senses may write (saved before, restored after). */
export const SENSE_PARAMS = [...new Set(SENSES.flatMap((s) => Object.keys(s.apply(0))))];

/*  Smooths the per-frame readings into the 0..1 senses.
    update (hands, dt) takes the measureHand() results of this frame. */
export class GestureTracker {
    constructor() {
        this.values = Object.fromEntries(SENSES.map((s) => [s.id, 0]));
        this.values.height = 0.5;
        this.present = false;
        this.last = null;             // palm centre of the previous frame
    }

    update(hands, dt) {
        const seen = hands.filter(Boolean);
        const step = clamp01(dt);
        const glide = (id, target, seconds) => {
            this.values[id] += (target - this.values[id]) * (1 - Math.exp(-step / seconds));
        };

        this.present = seen.length > 0;
        if (! this.present) {
            // Hands left the picture: effects relax, the filter stays where it was put.
            glide('open', 0, 0.5);
            glide('pinch', 0, 0.5);
            glide('apart', 0, 1.2);
            glide('motion', 0, 0.4);
            this.last = null;
            return this.values;
        }

        const mean = (key) => seen.reduce((sum, h) => sum + h[key], 0) / seen.length;
        const max = (key) => Math.max(...seen.map((h) => h[key]));
        const centre = { x: mean('x'), y: mean('y') };

        glide('open', max('open'), 0.09);
        glide('pinch', max('pinch'), 0.09);
        // Image y runs downwards; use the middle of the frame so it is reachable.
        glide('height', 1 - span(centre.y, 0.18, 0.82), 0.12);
        if (seen.length >= 2)
            glide('apart', span(Math.abs(seen[0].x - seen[1].x), 0.18, 0.7), 0.15);
        else
            glide('apart', 0, 1.2);

        // Speed in frame-widths per second; rises fast, falls slowly.
        let speed = 0;
        if (this.last && step > 0)
            speed = Math.hypot(centre.x - this.last.x, centre.y - this.last.y) / step;
        const moving = span(speed, 0.25, 2.2);
        glide('motion', moving, moving > this.values.motion ? 0.08 : 0.6);
        this.last = centre;

        return this.values;
    }
}
