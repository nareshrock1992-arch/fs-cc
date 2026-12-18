/**
 * UI Phase 0 PR-A, row A1 — the Queue / Agent / Volume CSV goes through the API client, so the
 * request carries the sign-in token (a plain <a href> link had none and got 401) and every filter.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useAuth.js', () => ({ getToken: () => 'tok-123', clearToken: vi.fn() }));

const { api, Reports } = await import('../../api/client.js');

describe('A1 report CSV export helper', () => {
  it('calls the same export endpoint with the token header, type, csv format and the date range, as a file', async () => {
    let seen = null;
    api.defaults.adapter = async (config) => { seen = config; return { data: 'queue_name,offered\n', status: 200, statusText: 'OK', headers: {}, config }; };
    const out = await Reports.exportFile('queue-performance', { from: '2026-12-12', to: '2026-12-18' });
    expect(out).toBe('queue_name,offered\n');
    expect(seen.url).toBe('/reports/export');
    expect(seen.params).toEqual({ type: 'queue-performance', format: 'csv', from: '2026-12-12', to: '2026-12-18' });
    expect(seen.headers.Authorization).toBe('Bearer tok-123');
    expect(seen.responseType).toBe('blob');
  });

  it('no longer offers a token-less link', () => {
    expect(Reports.exportUrl).toBeUndefined();
  });
});
