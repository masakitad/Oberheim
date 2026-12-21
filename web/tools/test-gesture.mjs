// Offline check of gesture.js: synthetic hands in, senses and parameters out.
//   node web/tools/test-gesture.mjs
import { GestureTracker, SENSES, SENSE_PARAMS, measureHand } from '../src/gesture.js';
import { PARAMS } from '../src/params.gen.js';

let failures = 0;
const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
    if (! ok) ++failures;
};

/*  A schematic right hand, fingers pointing up, palm length `size`, centred
    near (cx, cy). curl 0 = straight fingers, 1 = fist; fan = finger splay. */
function hand({ cx = 0.5, cy = 0.5, size = 0.12, curl = 0, fan = 1, pinch = false, aspect = 4 / 3 } = {}) {
    const points = Array.from({ length: 21 }, () => ({ x: cx, y: cy, z: 0 }));
    const put = (i, dx, dy) => { points[i] = { x: cx + dx * size / aspect, y: cy - dy * size, z: 0 }; };
    put(0, 0, -0.5);                                            // wrist
    const bases = [[-0.45, 0.45], [-0.15, 0.5], [0.12, 0.47], [0.38, 0.38]];
    bases.forEach(([bx, by], f) => {
        const base = 5 + f * 4;
        const angle = (f - 1.5) * 0.28 * fan;                    // splay from vertical
        const length = [0.85, 0.95, 0.88, 0.7][f] * (1 - 0.85 * curl);
        for (let j = 0; j < 4; ++j)
            put(base + j, bx + Math.sin(angle) * length * j / 3, by + Math.cos(angle) * length * j / 3);
    });
    const thumb = (0.9 + 0.5 * fan) * (1 - 0.6 * curl);
    for (let j = 1; j <= 4; ++j) put(j, -0.3 - thumb * 0.22 * j, -0.3 + 0.2 * j);
    if (pinch) { points[4] = { ...points[8] }; }
    return points;
}

const m = (options) => measureHand(hand(options));
const open = m({ fan: 1.6 }), flat = m({ fan: 0.3 }), fist = m({ curl: 1 });
check('wide-open hand reads open', open.open > 0.85, `open=${open.open.toFixed(2)}`);
check('closed-finger flat hand reads partly open', flat.open > 0.15 && flat.open < open.open - 0.2, `open=${flat.open.toFixed(2)}`);
check('fist reads closed', fist.open < 0.05, `open=${fist.open.toFixed(2)}`);
check('pinch detected', m({ pinch: true }).pinch > 0.9 && open.pinch < 0.1);
check('fist is not a pinch', fist.pinch < 0.1, `pinch=${fist.pinch.toFixed(2)}`);
const near = m({ size: 0.25, fan: 1.6 }), far = m({ size: 0.06, fan: 1.6 });
check('distance from the camera does not matter', Math.abs(near.open - far.open) < 0.02);
check('degenerate hand is ignored', measureHand(Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 }))) === null);

const run = (tracker, frames, seconds = 1) => {
    let v;
    for (let i = 0; i < seconds * 30; ++i) v = tracker.update(frames(i).map((h) => measureHand(h)), 1 / 30);
    return { ...v };
};
let t = new GestureTracker();
let v = run(t, () => [hand({ fan: 1.6, cy: 0.2 })]);
check('open hand held high', v.open > 0.85 && v.height > 0.9 && v.apart < 0.05 && v.motion < 0.05);
v = run(t, () => [hand({ curl: 1, cy: 0.8 })]);
check('fist held low', v.open < 0.05 && v.height < 0.1);
v = run(t, () => [hand({ cx: 0.15 }), hand({ cx: 0.85 })]);
check('two hands apart', v.apart > 0.9, `apart=${v.apart.toFixed(2)}`);
v = run(t, (i) => [hand({ cx: 0.5 + 0.2 * Math.sin(i * 0.9) })]);
check('waving raises motion', v.motion > 0.6, `motion=${v.motion.toFixed(2)}`);
const heightBefore = v.height;
v = run(t, () => [], 4);
check('hands gone: effects relax, height holds',
      v.open < 0.01 && v.apart < 0.05 && v.motion < 0.01 && Math.abs(v.height - heightBefore) < 1e-9);
v = run(new GestureTracker(), () => [null, hand({ fan: 1.6 })]);
check('unmeasurable hand is skipped', v.open > 0.85);

const byId = new Map(PARAMS.map((p) => [p.id, p]));
let inRange = true;
for (const sense of SENSES) {
    for (const x of [0, 0.25, 0.5, 0.75, 1]) {
        for (const [id, value] of Object.entries(sense.apply(x))) {
            const p = byId.get(id);
            if (! p || ! (value >= p.min && value <= p.max)) { inRange = false; console.log('  bad', sense.id, id, value); }
        }
    }
}
check('every mapping stays inside its parameter range', inRange, `${SENSE_PARAMS.length} parameters`);
const delay = SENSES.find((s) => s.id === 'open').apply;
check('open hand brings in the stereo delay', delay(0).delay_mix === 0 && delay(1).delay_mix >= 0.5);

if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log('all gesture checks passed');
