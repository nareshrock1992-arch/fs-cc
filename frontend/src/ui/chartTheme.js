// One place for chart colours and chart text styles (Reports, Agent Performance, Live Ops).
//
// UI Phase 1A: the values are EXACTLY what each chart drew before (no visible change). Where a
// chart already used a design token (rgb(var(--…))) it still does, so it follows light/dark on
// its own. The hex values below have no matching token today; they are kept as they were, in this
// one table, so a later phase can move them onto tokens in a single, reviewed change.

/** Font of chart axis ticks. */
export const CHART_FONT = 'Inter, system-ui, sans-serif';

/** Series colours by chart. */
export const SERIES = {
  // Reports → Volume trend (lines)
  reports: {
    offered:   '#4C8EF5',   // blue
    answered:  '#27C98A',   // green
    abandoned: '#EF4444',   // red
    ivr:       '#F5A623',   // amber
  },
  // Agent Performance → daily trend (bars + single-metric lines)
  performance: {
    offered:  '#3B82F6',
    answered: '#27C98A',
    missed:   '#EF4444',
    rate:     '#27C98A',    // answer-rate line
    talk:     '#2563EB',    // avg-talk line
    ring:     '#F5A623',    // avg-ring line
  },
  // Live Ops → Calls by hour (stacked bars) — token-backed, follows the theme
  liveOps: {
    answered:  'rgb(var(--status-available))',
    abandoned: 'rgb(var(--status-error))',
  },
};

/**
 * Reports page chart chrome (grid, axis ticks, tooltip, legend) for light or dark.
 * Dark values equal the dark tokens (#1C2A42 = --border, #2A3A56 = --border-strong,
 * #0B1220 = --surface, #E8ECF6 = --text-primary); light values are kept as before.
 */
export function reportsChartStyle(isDark) {
  return {
    grid: isDark ? { stroke: '#1C2A42' } : { stroke: '#e5e7eb' },
    axis: isDark
      ? { stroke: '#2A3A56', fontSize: 11, fontFamily: CHART_FONT, fill: 'rgb(var(--text-secondary))' }
      : { stroke: '#C5D0DD', fontSize: 11, fontFamily: CHART_FONT, fill: 'rgb(var(--text-secondary))' },
    tooltip: isDark
      ? { background: '#0B1220', border: '1px solid #1C2A42', borderRadius: 6, fontSize: 12, color: '#E8ECF6' }
      : { background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 12, color: '#111827' },
    legend: { fontSize: 12, color: isDark ? '#8891A3' : '#6b7280' },
  };
}

/** Agent Performance trend chart chrome (same in light and dark). */
export const performanceChartStyle = {
  grid: 'rgba(139,153,184,0.12)',
  axisTick: { fontSize: 11, fill: 'rgb(var(--text-secondary))', fontFamily: CHART_FONT },
  tooltip: { fontSize: 12 },
};

/** Live Ops "Calls by hour" chart chrome — token-backed. */
export const liveOpsChartStyle = {
  grid: 'rgb(var(--border))',
  cursor: 'rgb(var(--border) / 0.4)',
};
