import { describe, it, expect, vi, beforeEach } from 'vitest';

// F-1a P7: the quality CSV export is logged as REPORT_EXPORTED (view, period, row count) — never scores or comments.
vi.mock('../../../services/auditService.js', () => ({ writeAudit: vi.fn(async () => {}), staffActor: vi.fn() }));
vi.mock('../../../services/qmService.js', () => {
  class QmError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }
  return {
    QmError,
    loadStaff: vi.fn(async (id) => (id === 7 ? { id: 7, username: 'sup1', role: 'supervisor' } : null)),
    REPORT_VIEWS: { agents: { key: 'agents', columns: [{ key: 'agent_id', label: 'Agent' }] } },
    qualityReport: vi.fn(async () => ({ range: { from: '2026-12-01', to: '2026-12-22' },
      agents: [{ agent_id: 'a1', comment: 'private note' }, { agent_id: 'a2', comment: 'x' }] })),
  };
});

const { writeAudit } = await import('../../../services/auditService.js');
const { exportReport } = await import('../../../controllers/qualityController.js');

const res = () => {
  const r = { statusCode: 200, headersSent: false, headers: {} };
  r.status = vi.fn((c) => { r.statusCode = c; return r; });
  r.json = vi.fn((b) => { r.body = b; return r; });
  r.setHeader = vi.fn((k, v) => { r.headers[k] = v; });
  r.send = vi.fn((b) => { r.body = b; r.headersSent = true; return r; });
  r.end = vi.fn(() => r);
  return r;
};

beforeEach(() => writeAudit.mockClear());

describe('P7 quality export audit', () => {
  it('logs REPORT_EXPORTED with view, period and row count, and no report content', async () => {
    const r = res();
    await exportReport({ user: { id: 7 }, query: { view: 'agents' } }, r);
    expect(r.headers['Content-Type']).toBe('text/csv');
    expect(writeAudit).toHaveBeenCalledTimes(1);
    const [a] = writeAudit.mock.calls[0];
    expect(a).toMatchObject({ actor: 'sup1', actorRole: 'supervisor', action: 'REPORT_EXPORTED', entityType: 'report',
      entityId: 'quality-agents', newValue: { type: 'quality-agents', format: 'csv', from: '2026-12-01', to: '2026-12-22', rows: 2 } });
    expect(JSON.stringify(a)).not.toContain('private note');
  });

  it('an unknown view or an unknown user is refused and not logged', async () => {
    const r1 = res();
    await exportReport({ user: { id: 7 }, query: { view: 'constructor' } }, r1);
    expect(r1.statusCode).toBe(400);
    const r2 = res();
    await exportReport({ user: { id: 99 }, query: { view: 'agents' } }, r2);
    expect(r2.statusCode).toBe(403);
    expect(writeAudit).not.toHaveBeenCalled();
  });
});
