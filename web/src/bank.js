// Patch memory: 12 banks x 10 programs, with bank 1 pre-filled from the
// factory presets. Reads and writes the native plug-in's .ob8bank XML
// (OB8Bank > BANK > Bank > Patch > PARAMETERS > PARAM), so banks move freely
// between the web and native versions.
import { FACTORY_PRESETS } from './params.gen.js';
import { PARAMS, PARAM_INDEX } from './store.js';

export const NUM_BANKS = 12;
export const PATCHES_PER_BANK = 10;

/* A slot is { name, values } where values is null for a never-stored slot. */
export function createFactoryBank() {
    const banks = [];
    for (let b = 0; b < NUM_BANKS; ++b) {
        const bank = [];
        for (let p = 0; p < PATCHES_PER_BANK; ++p)
            bank.push({ name: `Init ${b * PATCHES_PER_BANK + p + 1}`, values: null });
        banks.push(bank);
    }
    FACTORY_PRESETS.slice(0, PATCHES_PER_BANK).forEach((preset, i) => {
        banks[0][i] = { name: preset.name, values: { ...preset.values } };
    });
    return { name: 'User Bank', banks };
}

/* Coerces anything (parsed JSON, parsed XML) into a well-formed bank. */
export function normaliseBank(raw) {
    const bank = createFactoryBank();
    for (const row of bank.banks) for (const slot of row) slot.values = null;
    if (typeof raw?.name === 'string') bank.name = raw.name;

    for (let b = 0; b < NUM_BANKS; ++b) {
        for (let p = 0; p < PATCHES_PER_BANK; ++p) {
            const slot = raw?.banks?.[b]?.[p];
            if (! slot) continue;
            if (typeof slot.name === 'string') bank.banks[b][p].name = slot.name;
            if (slot.values && typeof slot.values === 'object') {
                const values = {};
                for (const [id, v] of Object.entries(slot.values))
                    if (PARAM_INDEX.has(id) && Number.isFinite(v)) values[id] = v;
                bank.banks[b][p].values = values;
            }
        }
    }
    return bank;
}

const escapeXml = (s) => s.replace(/[<>&"]/g, (c) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);

export function bankToXml(bank) {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '',
        `<OB8Bank version="1" name="${escapeXml(bank.name)}">`,
        `  <BANK name="${escapeXml(bank.name)}">`];
    bank.banks.forEach((row, b) => {
        lines.push(`    <Bank index="${b}">`);
        for (const slot of row) {
            if (! slot.values) {
                lines.push(`      <Patch name="${escapeXml(slot.name)}"/>`);
                continue;
            }
            lines.push(`      <Patch name="${escapeXml(slot.name)}">`, '        <PARAMETERS>');
            for (const p of PARAMS)
                if (p.id in slot.values)
                    lines.push(`          <PARAM id="${p.id}" value="${slot.values[p.id]}"/>`);
            lines.push('        </PARAMETERS>', '      </Patch>');
        }
        lines.push('    </Bank>');
    });
    lines.push('  </BANK>', '</OB8Bank>', '');
    return lines.join('\n');
}

/* Throws an Error with a user-facing message if the text is not a bank. */
export function bankFromXml(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('not a valid XML file');
    const root = doc.documentElement;
    const bankEl = root.tagName === 'BANK' ? root
        : [...root.children].find((c) => c.tagName === 'BANK');
    if (root.tagName !== 'OB8Bank' && root.tagName !== 'BANK' || ! bankEl)
        throw new Error('not an OB-8 bank file');

    const raw = { name: bankEl.getAttribute('name') ?? 'User Bank', banks: [] };
    [...bankEl.children].filter((c) => c.tagName === 'Bank').forEach((bankRow) => {
        raw.banks.push([...bankRow.children].filter((c) => c.tagName === 'Patch').map((patch) => {
            const params = [...patch.children].find((c) => c.tagName === 'PARAMETERS');
            if (! params) return { name: patch.getAttribute('name') ?? '', values: null };
            const values = {};
            for (const param of params.children) {
                if (param.tagName !== 'PARAM') continue;
                values[param.getAttribute('id')] = parseFloat(param.getAttribute('value'));
            }
            return { name: patch.getAttribute('name') ?? '', values };
        }));
    });
    return normaliseBank(raw);
}
