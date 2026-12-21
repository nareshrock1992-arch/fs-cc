/**
 * UI Phase 1A — chart colours moved into ui/chartTheme.js. The values must be exactly what each
 * chart drew before (copied from Reports.jsx, AgentPerformanceDashboard.jsx and liveops/Panels.jsx
 * on main 32c7a9d6), in light and dark, so nothing changes on screen.
 */
import { describe, expect, it } from 'vitest';
import { CHART_FONT, SERIES, reportsChartStyle, performanceChartStyle, liveOpsChartStyle } from '../chartTheme.js';

describe('chartTheme — colours unchanged', () => {
  it('Reports volume lines', () => {
    expect(SERIES.reports).toEqual({ offered: '#4C8EF5', answered: '#27C98A', abandoned: '#EF4444', ivr: '#F5A623' });
  });

  it('Reports chart chrome, light', () => {
    expect(reportsChartStyle(false)).toEqual({
      grid: { stroke: '#e5e7eb' },
      axis: { stroke: '#C5D0DD', fontSize: 11, fontFamily: 'Inter, system-ui, sans-serif', fill: 'rgb(var(--text-secondary))' },
      tooltip: { background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 12, color: '#111827' },
      legend: { fontSize: 12, color: '#6b7280' },
    });
  });

  it('Reports chart chrome, dark', () => {
    expect(reportsChartStyle(true)).toEqual({
      grid: { stroke: '#1C2A42' },
      axis: { stroke: '#2A3A56', fontSize: 11, fontFamily: 'Inter, system-ui, sans-serif', fill: 'rgb(var(--text-secondary))' },
      tooltip: { background: '#0B1220', border: '1px solid #1C2A42', borderRadius: 6, fontSize: 12, color: '#E8ECF6' },
      legend: { fontSize: 12, color: '#8891A3' },
    });
  });

  it('Agent Performance trend (same in light and dark)', () => {
    expect(SERIES.performance).toEqual({
      offered: '#3B82F6', answered: '#27C98A', missed: '#EF4444', rate: '#27C98A', talk: '#2563EB', ring: '#F5A623',
    });
    expect(performanceChartStyle).toEqual({
      grid: 'rgba(139,153,184,0.12)',
      axisTick: { fontSize: 11, fill: 'rgb(var(--text-secondary))', fontFamily: 'Inter, system-ui, sans-serif' },
      tooltip: { fontSize: 12 },
    });
  });

  it('Live Ops calls by hour (token-backed)', () => {
    expect(SERIES.liveOps).toEqual({ answered: 'rgb(var(--status-available))', abandoned: 'rgb(var(--status-error))' });
    expect(liveOpsChartStyle).toEqual({ grid: 'rgb(var(--border))', cursor: 'rgb(var(--border) / 0.4)' });
  });

  it('one chart font', () => {
    expect(CHART_FONT).toBe('Inter, system-ui, sans-serif');
  });
});
