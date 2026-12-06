// The curves of the rig model in etp12-sim.mjs, and how a curve list edited in the Rig Simulator
// (name, unit, on or off, extra curves) is checked and applied. Shared by the simulator itself and by
// the Rig Simulator program's form, so both agree on what is allowed.

/** [signal, unit the model computes in, description] */
export const RIG_CURVES = [
  ['DMEA', 'm', 'Hole depth'],
  ['DBTM', 'm', 'Bit depth'],
  ['BPOS', 'm', 'Block position'],
  ['HKLD', 'kN', 'Hookload'],
  ['WOB', 'kN', 'Weight on bit'],
  ['RPM', 'rpm', 'Rotary speed'],
  ['TQA', 'kN.m', 'Torque'],
  ['ROP', 'm/h', 'Rate of penetration'],
  ['SPPA', 'kPa', 'Standpipe pressure'],
  ['TFLO', 'L/min', 'Flow in'],
  ['MFOA', 'L/min', 'Flow out'],
  ['SPM1', '1/min', 'Pump 1 strokes'],
  ['SPM2', '1/min', 'Pump 2 strokes'],
  ['MWIN', 'g/cm3', 'Mud weight in'],
  ['MWOUT', 'g/cm3', 'Mud weight out'],
  ['ECD', 'g/cm3', 'Equivalent circulating density'],
  ['TVA', 'm3', 'Active tank volume'],
  ['GASA', '%', 'Total gas'],
  ['MTOA', 'degC', 'Mud temperature out'],
];

/** Units a model curve can be sent in: model unit -> { unit: [factor, offset] }, value * factor + offset. */
export const UNIT_CHOICES = {
  m: { m: [1, 0], ft: [3.280839895, 0] },
  kN: { kN: [1, 0], klbf: [0.2248089431, 0], kdaN: [0.1, 0], tonf: [0.1124044715, 0] },
  rpm: { rpm: [1, 0] },
  'kN.m': { 'kN.m': [1, 0], 'kft.lbf': [0.7375621493, 0], 'N.m': [1000, 0] },
  'm/h': { 'm/h': [1, 0], 'ft/h': [3.280839895, 0] },
  kPa: { kPa: [1, 0], psi: [0.1450377377, 0], bar: [0.01, 0], MPa: [0.001, 0] },
  'L/min': { 'L/min': [1, 0], 'galUS/min': [0.2641720524, 0], 'm3/min': [0.001, 0] },
  '1/min': { '1/min': [1, 0] },
  'g/cm3': { 'g/cm3': [1, 0], 'lbm/galUS': [8.345404452, 0], 'kg/m3': [1000, 0] },
  m3: { m3: [1, 0], bbl: [6.289810770, 0] },
  '%': { '%': [1, 0], ppm: [10000, 0] },
  degC: { degC: [1, 0], degF: [1.8, 32] },
};

const MODEL = new Map(RIG_CURVES.map(([signal, unit, description]) => [signal, { unit, description }]));
const MNEMONIC = /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/;
const UNIT = /^[A-Za-z0-9%/.\-*^ ()[\]]{0,24}$/;

/** Every model curve, on, under its own name and unit: what the simulator sends when nothing was edited. */
export const defaultCurves = (count = RIG_CURVES.length) => RIG_CURVES.map(([signal, unit], i) => ({ signal, mnemonic: signal, unit, on: i < count }));

/**
 * Checks an edited curve list and returns it in a clean shape. Throws an Error with a sentence for
 * the person at the screen. A model curve is { signal, mnemonic, unit, on }; an extra curve is
 * { signal: null, mnemonic, unit, value, swing, on }: it holds `value` and wanders by up to `swing`.
 */
export function cleanCurves(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('The curve list is empty.');
  if (list.length > 60) throw new Error('At most 60 curves.');
  const seen = new Set(['time']);
  const signals = new Set();
  const out = list.map((c) => {
    const mnemonic = String(c?.mnemonic ?? '').trim();
    const on = c?.on !== false;
    if (!MNEMONIC.test(mnemonic)) throw new Error(`"${mnemonic}" is not a curve name: start with a letter, then up to 31 letters, digits, dots, dashes or underscores.`);
    if (on) {
      if (seen.has(mnemonic.toLowerCase())) throw new Error(mnemonic.toLowerCase() === 'time' ? 'TIME is the index of the log; give the curve another name.' : `Two curves are named ${mnemonic}.`);
      seen.add(mnemonic.toLowerCase());
    }
    if (c.signal) {
      const model = MODEL.get(c.signal);
      if (!model) throw new Error(`The rig model has no signal ${c.signal}.`);
      if (signals.has(c.signal)) throw new Error(`The signal ${c.signal} is listed twice.`);
      signals.add(c.signal);
      const unit = String(c.unit ?? model.unit);
      if (!UNIT_CHOICES[model.unit][unit]) throw new Error(`${mnemonic} (${model.description}) can be sent in ${Object.keys(UNIT_CHOICES[model.unit]).join(', ')}, not ${unit}.`);
      return { signal: c.signal, mnemonic, unit, on };
    }
    const unit = String(c.unit ?? '').trim();
    if (!UNIT.test(unit)) throw new Error(`"${unit}" is not a unit: up to 24 letters, digits and / . - % characters.`);
    const value = Number(c.value ?? 0);
    const swing = Number(c.swing ?? 0);
    if (!Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error(`The value of ${mnemonic} must be a number.`);
    if (!Number.isFinite(swing) || swing < 0 || swing > 1e9) throw new Error(`The swing of ${mnemonic} must be zero or more.`);
    return { signal: null, mnemonic, unit, value, swing, on };
  });
  if (!out.some((c) => c.on)) throw new Error('Tick at least one curve.');
  return out;
}

/**
 * Turns a clean curve list into what the simulator needs: the curves that are on, each with a
 * function from (model values, row number) to the number to send.
 */
export function curvePlan(list) {
  return list
    .filter((c) => c.on)
    .map((c, i) => {
      if (c.signal) {
        const model = MODEL.get(c.signal);
        const [factor, offset] = UNIT_CHOICES[model.unit][c.unit];
        return { mnemonic: c.mnemonic, unit: c.unit, description: model.description, value: (v) => v[c.signal] * factor + offset };
      }
      // A slow wave plus a faster ripple, each curve out of step with the next: steady but alive.
      const phase = i * 1.7;
      return { mnemonic: c.mnemonic, unit: c.unit, description: c.mnemonic, value: (_v, n) => c.value + c.swing * (0.75 * Math.sin(n / 97 + phase) + 0.25 * Math.sin(n / 7.3 + phase)) };
    });
}
