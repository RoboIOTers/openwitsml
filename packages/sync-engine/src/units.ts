/**
 * Unit conversion lives in @openwitsml/core (uom.ts: Energistics symbol grammar, rig aliases);
 * re-exported here so existing sync-engine imports keep working.
 */
export { canConvert, compatibleUnits, convertValue, converter, knownUnit, normalizeUnit, parseUnit, quantityOf } from '@openwitsml/core';

/** Round to a sane number of significant digits so 12.4 m/h → 40.68241469816273 ft/h does not bloat the wire. */
export function tidy(n: number, digits = 10): string {
  if (!Number.isFinite(n)) return String(n);
  return String(Number(n.toPrecision(digits)));
}
