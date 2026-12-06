/**
 * Units of measure, following the Energistics Unit of Measure Dictionary symbol grammar used by
 * WITSML 1.3.1.1 / 1.4.1.1: atoms joined by `.` (multiply) and `/` (divide, everything after the
 * first `/` is the denominator unless parenthesised), trailing integer exponents (`m3`, `s2`), SI
 * prefixes on SI atoms (`kPa`, `mD`, `nT`) and a few prefixed customary atoms (`klbf`, `kpsi`).
 *
 * Instead of a table of every symbol, each atom carries its SI factor and a dimension vector, so any
 * well-formed compound (`lbm/galUS`, `kN.m`, `dega/30m`, `bbl/min`, `us/ft`) converts to any other
 * of the same dimension. Rig systems' non-standard spellings (`ft/hr`, `klbs`, `gpm`, `SPM`, `ppg`)
 * are accepted through an alias table and normalised to the dictionary symbol.
 *
 * Temperature offsets apply only to a bare temperature (`degC` → `degF`); inside a compound a
 * temperature atom is a difference (`degF/100ft` → `degC/100m` scales only).
 */

/** Base dimensions: length, mass, time, current, temperature, amount, luminous intensity, angle, plus opaque ones. */
type Dim = Record<string, number>;

interface Atom {
  factor: number;
  dim: Dim;
  offset?: number;
  /** SI prefixes allowed ('si'), or only k/M ('km'), or none. */
  prefix?: 'si' | 'km';
}

const L = { L: 1 };
const M = { M: 1 };
const T = { T: 1 };
const d = (...parts: Dim[]): Dim => {
  const out: Dim = {};
  for (const p of parts) for (const [k, v] of Object.entries(p)) out[k] = (out[k] ?? 0) + v;
  return out;
};
const pow = (dim: Dim, n: number): Dim => Object.fromEntries(Object.entries(dim).map(([k, v]) => [k, v * n]));

const FORCE = d(M, L, pow(T, -2));
const PRESSURE = d(M, pow(L, -1), pow(T, -2));
const ENERGY = d(M, pow(L, 2), pow(T, -2));
const POWER = d(ENERGY, pow(T, -1));
const FT = 0.3048;
const LBM = 0.45359237;
const LBF = LBM * 9.80665;
const GAL_US = 0.003785411784;
const BBL = 42 * GAL_US;

const ATOMS: Record<string, Atom> = {
  // dimensionless
  '1': { factor: 1, dim: {} },
  Euc: { factor: 1, dim: {} },
  unitless: { factor: 1, dim: {} },
  '%': { factor: 0.01, dim: {} },
  ppk: { factor: 1e-3, dim: {} },
  ppdk: { factor: 1e-4, dim: {} },
  ppm: { factor: 1e-6, dim: {} },
  ppb: { factor: 1e-9, dim: {} },
  // length
  m: { factor: 1, dim: L, prefix: 'si' },
  ft: { factor: FT, dim: L, prefix: 'km' },
  ftUS: { factor: 1200 / 3937, dim: L },
  'ft[US]': { factor: 1200 / 3937, dim: L },
  in: { factor: 0.0254, dim: L },
  yd: { factor: 0.9144, dim: L },
  mi: { factor: 1609.344, dim: L },
  nautmi: { factor: 1852, dim: L },
  '10m': { factor: 10, dim: L },
  '30m': { factor: 30, dim: L },
  '100m': { factor: 100, dim: L },
  '30ft': { factor: 30 * FT, dim: L },
  '100ft': { factor: 100 * FT, dim: L },
  '100ft2': { factor: 100 * FT * FT, dim: pow(L, 2) },
  // mass
  g: { factor: 1e-3, dim: M, prefix: 'si' },
  t: { factor: 1000, dim: M },
  lbm: { factor: LBM, dim: M, prefix: 'km' },
  lb: { factor: LBM, dim: M },
  tonUS: { factor: 2000 * LBM, dim: M },
  tonUK: { factor: 2240 * LBM, dim: M },
  // time
  s: { factor: 1, dim: T, prefix: 'si' },
  min: { factor: 60, dim: T },
  h: { factor: 3600, dim: T },
  d: { factor: 86400, dim: T },
  wk: { factor: 604800, dim: T },
  a: { factor: 31557600, dim: T },
  Hz: { factor: 1, dim: pow(T, -1), prefix: 'si' },
  // force
  N: { factor: 1, dim: FORCE, prefix: 'si' },
  lbf: { factor: LBF, dim: FORCE, prefix: 'km' },
  kgf: { factor: 9.80665, dim: FORCE },
  tonf: { factor: 9806.65, dim: FORCE },
  tonfUS: { factor: 2000 * LBF, dim: FORCE },
  tonfUK: { factor: 2240 * LBF, dim: FORCE },
  dyne: { factor: 1e-5, dim: FORCE },
  // pressure
  Pa: { factor: 1, dim: PRESSURE, prefix: 'si' },
  bar: { factor: 1e5, dim: PRESSURE, prefix: 'si' },
  psi: { factor: LBF / 0.0254 ** 2, dim: PRESSURE, prefix: 'km' },
  atm: { factor: 101325, dim: PRESSURE },
  mmHg: { factor: 133.322387415, dim: PRESSURE },
  inHg: { factor: 3386.388640341, dim: PRESSURE },
  // energy, power
  J: { factor: 1, dim: ENERGY, prefix: 'si' },
  cal: { factor: 4.184, dim: ENERGY, prefix: 'km' },
  Btu: { factor: 1055.05585262, dim: ENERGY, prefix: 'km' },
  W: { factor: 1, dim: POWER, prefix: 'si' },
  hp: { factor: 745.69987158227, dim: POWER },
  // volume
  L: { factor: 1e-3, dim: pow(L, 3), prefix: 'si' },
  bbl: { factor: BBL, dim: pow(L, 3), prefix: 'km' },
  galUS: { factor: GAL_US, dim: pow(L, 3), prefix: 'km' },
  galUK: { factor: 0.00454609, dim: pow(L, 3) },
  Mft3: { factor: 1e6 * FT ** 3, dim: pow(L, 3) },
  // temperature
  K: { factor: 1, dim: { Θ: 1 }, prefix: 'si' },
  degC: { factor: 1, dim: { Θ: 1 }, offset: 273.15 },
  degF: { factor: 5 / 9, dim: { Θ: 1 }, offset: (459.67 * 5) / 9 },
  degR: { factor: 5 / 9, dim: { Θ: 1 } },
  deltaK: { factor: 1, dim: { Θ: 1 } },
  deltaC: { factor: 1, dim: { Θ: 1 } },
  deltaF: { factor: 5 / 9, dim: { Θ: 1 } },
  // angle and rotation
  rad: { factor: 1, dim: { A: 1 }, prefix: 'si' },
  dega: { factor: Math.PI / 180, dim: { A: 1 } },
  mina: { factor: Math.PI / 10800, dim: { A: 1 } },
  seca: { factor: Math.PI / 648000, dim: { A: 1 } },
  gon: { factor: Math.PI / 200, dim: { A: 1 } },
  c: { factor: 2 * Math.PI, dim: { A: 1 } },
  rev: { factor: 2 * Math.PI, dim: { A: 1 } },
  rpm: { factor: (2 * Math.PI) / 60, dim: { A: 1, T: -1 } },
  // electrical, magnetic
  A: { factor: 1, dim: { I: 1 }, prefix: 'si' },
  V: { factor: 1, dim: d(POWER, { I: -1 }), prefix: 'si' },
  ohm: { factor: 1, dim: d(POWER, { I: -2 }), prefix: 'si' },
  S: { factor: 1, dim: pow(d(POWER, { I: -2 }), -1), prefix: 'si' },
  C: { factor: 1, dim: { T: 1, I: 1 }, prefix: 'si' },
  T: { factor: 1, dim: d(M, pow(T, -2), { I: -1 }), prefix: 'si' },
  gauss: { factor: 1e-4, dim: d(M, pow(T, -2), { I: -1 }) },
  gamma: { factor: 1e-9, dim: d(M, pow(T, -2), { I: -1 }) },
  // amount, viscosity, permeability
  mol: { factor: 1, dim: { N: 1 }, prefix: 'si' },
  P: { factor: 0.1, dim: d(PRESSURE, T), prefix: 'si' },
  D: { factor: 9.869233e-13, dim: pow(L, 2), prefix: 'si' },
  // opaque log units: convert only to themselves
  gAPI: { factor: 1, dim: { gAPI: 1 } },
  dAPI: { factor: 1, dim: { dAPI: 1 } },
  pu: { factor: 1, dim: { pu: 1 } },
};

const SI_PREFIX: Record<string, number> = {
  Y: 1e24, Z: 1e21, E: 1e18, P: 1e15, T: 1e12, G: 1e9, M: 1e6, k: 1e3, h: 1e2, da: 1e1,
  d: 1e-1, c: 1e-2, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18,
};
const KM_PREFIX: Record<string, number> = { k: 1e3, M: 1e6 };

/**
 * Rig-system spellings → dictionary symbols, matched case-insensitively on the whole symbol and on
 * each atom. Kept explicit: an unknown unit is passed through untouched rather than guessed.
 */
const ALIASES: Record<string, string> = {
  hr: 'h', hrs: 'h', hour: 'h', sec: 's', secs: 's', mins: 'min',
  deg: 'dega', degree: 'dega', degrees: 'dega',
  '°': 'dega', '°c': 'degC', '°f': 'degF', degc: 'degC', degf: 'degF',
  klb: 'klbf', klbs: 'klbf', kips: 'klbf', kip: 'klbf',
  'ft.lb': 'ft.lbf', 'ft-lb': 'ft.lbf', 'ft-lbs': 'ft.lbf', ftlb: 'ft.lbf', ftlbs: 'ft.lbf',
  'kft.lb': 'kft.lbf', 'kft-lb': 'kft.lbf', 'kft-lbs': 'kft.lbf', kftlb: 'kft.lbf', kftlbs: 'kft.lbf',
  knm: 'kN.m',
  gpm: 'galUS/min', bpm: 'bbl/min', spm: '1/min', gal: 'galUS', usgal: 'galUS',
  ppg: 'lbm/galUS', sg: 'g/cm3', 'g/cc': 'g/cm3', gcc: 'g/cm3',
  psia: 'psi', kpsia: 'kpsi',
  api: 'gAPI', gapi: 'gAPI', usft: 'ftUS', percent: '%', pct: '%', none: 'Euc', frac: 'Euc', fraction: 'Euc',
};

export interface ParsedUnit {
  /** The symbol as given. */
  symbol: string;
  /** Dictionary spelling after alias normalisation. */
  canonical: string;
  /** SI value = value × factor + offset. */
  factor: number;
  offset: number;
  /** Stable key of the dimension vector; two units convert iff their keys match. */
  dimension: string;
}

const cache = new Map<string, ParsedUnit | null>();

/** Parse a unit symbol; undefined when any part of it is unknown. */
export function parseUnit(symbol: string): ParsedUnit | undefined {
  const hit = cache.get(symbol);
  if (hit !== undefined) return hit ?? undefined;
  const parsed = parseUncached(symbol);
  cache.set(symbol, parsed ?? null);
  return parsed;
}

export function knownUnit(symbol: string): boolean {
  return parseUnit(symbol) !== undefined;
}

/** The dictionary spelling of a symbol (`ft/hr` → `ft/h`); unknown symbols come back unchanged. */
export function normalizeUnit(symbol: string): string {
  return parseUnit(symbol)?.canonical ?? symbol;
}

/** True when `from` → `to` is identity or both parse to the same dimension. */
export function canConvert(from: string, to: string): boolean {
  if (from === to) return true;
  const a = parseUnit(from);
  const b = parseUnit(to);
  return Boolean(a && b && a.dimension === b.dimension);
}

export function convertValue(value: number, from: string, to: string): number {
  if (from === to) return value;
  const a = parseUnit(from);
  const b = parseUnit(to);
  if (!a || !b) throw new Error(`Unknown unit in conversion ${from} → ${to}`);
  if (a.dimension !== b.dimension) throw new Error(`Cannot convert ${from} (${quantityOf(from)}) to ${to} (${quantityOf(to)})`);
  if (a.factor === b.factor && a.offset === b.offset) return value;
  return (value * a.factor + a.offset - b.offset) / b.factor;
}

/** Returns a converter, or undefined when no arithmetic is needed. Throws for impossible conversions. */
export function converter(from: string, to: string): ((v: number) => number) | undefined {
  if (from === to) return undefined;
  if (!canConvert(from, to)) {
    const unknown = [from, to].filter((u) => !knownUnit(u));
    throw new Error(unknown.length ? `Unknown unit ${unknown.map((u) => `"${u}"`).join(' and ')} in conversion ${from} → ${to}` : `Cannot convert ${from} (${quantityOf(from)}) to ${to} (${quantityOf(to)})`);
  }
  const a = parseUnit(from) as ParsedUnit;
  const b = parseUnit(to) as ParsedUnit;
  if (a.factor === b.factor && a.offset === b.offset) return undefined;
  return (v) => (v * a.factor + a.offset - b.offset) / b.factor;
}

/** Common symbols per quantity, for pickers. The first entry is the SI/metric choice. */
export const COMMON_UNITS: Record<string, string[]> = {
  dimensionless: ['Euc', '%', 'ppm', 'm3/m3'],
  length: ['m', 'ft', 'in', 'mm', 'cm', 'km', 'ftUS'],
  'length per time': ['m/h', 'ft/h', 'm/min', 'ft/min', 'm/s', 'ft/s'],
  time: ['s', 'ms', 'min', 'h', 'd'],
  'time per length': ['us/ft', 'us/m', 's/m', 'min/m', 'min/ft'],
  mass: ['kg', 't', 'lbm', 'klbm', 'g'],
  force: ['kN', 'klbf', 'N', 'lbf', 'tonf', 'kgf', 'daN'],
  pressure: ['kPa', 'psi', 'bar', 'MPa', 'Pa', 'kpsi', 'atm', 'lbf/100ft2'],
  'mass per volume': ['kg/m3', 'g/cm3', 'lbm/galUS', 'lbm/ft3', 'lbm/bbl', 'kg/L'],
  'pressure per length': ['kPa/m', 'psi/ft', 'bar/m', 'Pa/m'],
  'volume per time': ['m3/min', 'L/min', 'galUS/min', 'bbl/min', 'm3/h', 'm3/d', 'bbl/d'],
  volume: ['m3', 'L', 'bbl', 'galUS', 'ft3'],
  'energy, torque': ['kN.m', 'kft.lbf', 'N.m', 'ft.lbf', 'J', 'kJ'],
  power: ['kW', 'hp', 'W'],
  temperature: ['degC', 'degF', 'K'],
  'plane angle': ['dega', 'rad'],
  'angle per length': ['dega/30m', 'dega/100ft', 'dega/m', 'dega/ft'],
  'angular velocity': ['rpm', 'rad/s', 'c/s', 'dega/s'],
  frequency: ['1/min', 'Hz', '1/s'],
  'dynamic viscosity': ['cP', 'mPa.s', 'Pa.s'],
  'electrical resistivity': ['ohm.m'],
  'magnetic flux density': ['nT', 'uT', 'gamma'],
  'gamma ray': ['gAPI'],
};

let quantityByDim: Map<string, string> | undefined;

/** A readable quantity name (`pressure`, `length per time`), the raw dimension, or 'unknown'. */
export function quantityOf(symbol: string): string {
  const p = parseUnit(symbol);
  if (!p) return 'unknown';
  if (!quantityByDim) {
    quantityByDim = new Map();
    for (const [quantity, units] of Object.entries(COMMON_UNITS)) {
      const u = parseUnit(units[0]);
      if (u && !quantityByDim.has(u.dimension)) quantityByDim.set(u.dimension, quantity);
    }
  }
  return quantityByDim.get(p.dimension) ?? (p.dimension || 'dimensionless');
}

/** Common units the given symbol converts to (itself first), for a unit picker. */
export function compatibleUnits(symbol: string): string[] {
  const p = parseUnit(symbol);
  if (!p) return [];
  const list = Object.values(COMMON_UNITS)
    .flat()
    .filter((u) => parseUnit(u)?.dimension === p.dimension);
  return [...new Set([p.canonical, ...list])];
}

// ------------------------------------------------------------------ parser

interface Partial {
  factor: number;
  dim: Dim;
  offset: number;
  atoms: number;
}

function parseUncached(raw: string): ParsedUnit | undefined {
  const symbol = raw.trim();
  if (!symbol) return undefined;
  const whole = ALIASES[symbol.toLowerCase()];
  const canonicalSource = whole && !(symbol in ATOMS) ? whole : symbol;
  const rebuilt: string[] = [];
  const p = parseExpr(canonicalSource, rebuilt);
  if (!p) return undefined;
  const canonical = rebuilt.join('');
  // Offsets only make sense for a bare absolute temperature.
  const offset = p.atoms === 1 && Object.keys(p.dim).length === 1 && p.dim.Θ === 1 ? p.offset : 0;
  return { symbol, canonical, factor: p.factor, offset, dimension: dimKey(p.dim) };
}

/** term ( ('.'|'/') term )* — after the first '/', '.'-joined terms stay in the denominator. */
function parseExpr(src: string, out: string[]): Partial | undefined {
  const tokens = src.match(/\(|\)|\.|\/|[^.\/()]+/g);
  if (!tokens) return undefined;
  let i = 0;
  const expr = (): Partial | undefined => {
    let acc: Partial = { factor: 1, dim: {}, offset: 0, atoms: 0 };
    let sign = 1;
    let first = true;
    while (i < tokens.length && tokens[i] !== ')') {
      const t = tokens[i];
      if (t === '.' || t === '/') {
        if (first) return undefined;
        if (t === '/') sign = -1;
        out.push(t);
        i++;
        continue;
      }
      let term: Partial | undefined;
      if (t === '(') {
        out.push('(');
        i++;
        term = expr();
        if (!term || tokens[i] !== ')') return undefined;
        out.push(')');
        i++;
      } else {
        term = atomTerm(t, out);
        i++;
      }
      if (!term) return undefined;
      acc = {
        factor: acc.factor * term.factor ** sign,
        dim: d(acc.dim, pow(term.dim, sign)),
        offset: term.offset,
        atoms: acc.atoms + term.atoms,
      };
      first = false;
    }
    return first ? undefined : acc;
  };
  const r = expr();
  return r && i === tokens.length ? r : undefined;
}

function atomTerm(token: string, out: string[]): Partial | undefined {
  const direct = lookupAtom(token);
  if (direct) {
    out.push(direct.name);
    return { factor: direct.factor, dim: direct.dim, offset: direct.offset ?? 0, atoms: 1 };
  }
  const alias = ALIASES[token.toLowerCase()];
  if (alias) {
    const sub: string[] = [];
    const p = parseExpr(alias, sub);
    if (p) {
      out.push(sub.length > 1 && !sub.includes('(') && out.length > 0 && out[out.length - 1] === '/' ? `(${sub.join('')})` : sub.join(''));
      return p;
    }
  }
  const m = /^(.*?[^\d])(\d+)$/.exec(token);
  if (m) {
    const base = lookupAtom(m[1]);
    const n = Number(m[2]);
    if (base && n > 0) {
      out.push(base.name + m[2]);
      return { factor: base.factor ** n, dim: pow(base.dim, n), offset: 0, atoms: 1 };
    }
  }
  if (/^\d+(\.\d+)?$/.test(token)) {
    out.push(token);
    return { factor: Number(token), dim: {}, offset: 0, atoms: 0 };
  }
  return undefined;
}

function lookupAtom(token: string): (Atom & { name: string }) | undefined {
  return lookupExact(token) ?? lookupIgnoringCase(token);
}

function lookupExact(token: string): (Atom & { name: string }) | undefined {
  const exact = ATOMS[token];
  if (exact) return { ...exact, name: token };
  for (const [p, f] of Object.entries(SI_PREFIX)) {
    if (!token.startsWith(p) || token.length === p.length) continue;
    const base = ATOMS[token.slice(p.length)];
    if (!base?.prefix) continue;
    if (base.prefix === 'km' && !(p in KM_PREFIX)) continue;
    return { ...base, factor: base.factor * f, offset: undefined, name: token };
  }
  return undefined;
}

let caseIndex: Map<string, { plain: string[]; prefixed: string[] }> | undefined;

/**
 * `FT`, `PSI`, `KLBF` from rig systems that upper-case everything: accept a case-insensitive match
 * when it is unambiguous, preferring an unprefixed atom (`FT` → ft, not femtotesla). `MPA` stays
 * unknown because it could be MPa or mPa.
 */
function lookupIgnoringCase(token: string): (Atom & { name: string }) | undefined {
  if (!caseIndex) {
    caseIndex = new Map();
    const add = (name: string, plain: boolean) => {
      const k = name.toLowerCase();
      const e = caseIndex!.get(k) ?? { plain: [], prefixed: [] };
      (plain ? e.plain : e.prefixed).push(name);
      caseIndex!.set(k, e);
    };
    for (const [name, a] of Object.entries(ATOMS)) {
      add(name, true);
      if (!a.prefix) continue;
      for (const p of Object.keys(a.prefix === 'si' ? SI_PREFIX : KM_PREFIX)) add(p + name, false);
    }
  }
  const e = caseIndex.get(token.toLowerCase());
  if (!e) return undefined;
  const pick = e.plain.length === 1 ? e.plain[0] : e.plain.length === 0 && e.prefixed.length === 1 ? e.prefixed[0] : undefined;
  return pick ? lookupExact(pick) : undefined;
}

function dimKey(dim: Dim): string {
  return Object.entries(dim)
    .filter(([, v]) => v !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}${v}`)
    .join('.');
}
