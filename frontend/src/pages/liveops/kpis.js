// KPI strip (LO-6a): which figures exist, which are shown by default, and how saved choices are cleaned.
// Formulas live in model.js and the page; this file only names the tiles.
export const KPI_TILES = [
  // [id, group, label]
  ['waiting',   'now',   'Waiting'],
  ['longest',   'now',   'Longest wait'],
  ['agents',    'now',   'Agents available'],
  ['active',    'now',   'Active calls'],
  ['sl',        'today', 'Service level'],
  ['avgwait',   'today', 'Avg wait'],
  ['answered',  'today', 'Answered'],
  ['abandoned', 'today', 'Abandoned'],
  ['offered',   'today', 'Offered'],
];
export const KPI_IDS = KPI_TILES.map(([id]) => id);
// Active calls is off by default: it almost always equals "on call" in the Agents bar.
export const KPI_DEFAULT = ['waiting', 'longest', 'agents', 'sl', 'avgwait', 'answered', 'abandoned'];
export const KPI_DEFAULTS = { collapsed: false, tiles: KPI_DEFAULT };

/** Saved KPI settings → always valid: known ids in display order, at least one tile. */
export function sanitizeKpi(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const tiles = Array.isArray(r.tiles) ? KPI_IDS.filter((id) => r.tiles.includes(id)) : [];
  return { collapsed: r.collapsed === true, tiles: tiles.length ? tiles : KPI_DEFAULT };
}
