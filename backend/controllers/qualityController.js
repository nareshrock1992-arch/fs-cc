import * as qm from '../services/qmService.js';
import { toCsv } from '../utils/csv.js';
import { writeAudit } from '../services/auditService.js';

// ─────────────────────────────────────────────────────────────────────────────
// QM1 quality scoring — portal API (/api/quality, staff JWT; agent tokens are refused
// by requireAuth before this). Contract: FS-ENGINEERING/feature-briefs/qm1-api-contract.md.
// Every handler reads the user fresh from the database (qmService.loadStaff).
// ─────────────────────────────────────────────────────────────────────────────

/** Send a QmError as { error, code?, details? }; anything else goes to the error handler. */
export function sendError(res, err) {
  if (!(err instanceof qm.QmError)) throw err;
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.details !== undefined) body.details = err.details;
  return res.status(err.status).json(body);
}

/** Wrap a handler (user, req, res) → JSON body. */
function handler(fn, { status = 200, loadUser = qm.loadStaff } = {}) {
  return async function qmHandler(req, res) {
    try {
      const user = await loadUser(req.user?.id);
      if (!user) return res.status(403).json({ error: 'You are not allowed to do this', code: 'NO_PERMISSION' });
      const out = await fn(user, req, res);
      if (res.headersSent) return undefined;
      if (out === undefined) return res.status(204).end();
      return res.status(status).json(out);
    } catch (err) { return sendError(res, err); }
  };
}

export const listForms       = handler((u) => qm.listForms(u));
export const getForm         = handler((u, req) => qm.getForm(u, req.params.id));
export const getFormVersion  = handler((u, req) => qm.getFormVersion(u, req.params.id, req.params.version));
export const createForm      = handler((u, req) => qm.createForm(u, req.body), { status: 201 });
export const updateForm      = handler((u, req) => qm.updateForm(u, req.params.id, req.body));
export const publishForm     = handler((u, req) => qm.publishForm(u, req.params.id));
export const discardDraft    = handler((u, req) => qm.discardDraft(u, req.params.id));
export const retireForm      = handler((u, req) => qm.retireForm(u, req.params.id));
export const deleteForm      = handler((u, req) => qm.deleteForm(u, req.params.id));

export const callForScoring   = handler((u, req) => qm.callForScoring(u, req.params.callUuid));
export const listEvaluations  = handler((u, req) => qm.listEvaluations(u, req.query || {}));
export const getEvaluation    = handler((u, req) => qm.getEvaluation(u, req.params.id));
export const createEvaluation = handler((u, req) => qm.createEvaluation(u, req.body), { status: 201 });
export const updateEvaluation = handler((u, req) => qm.updateEvaluation(u, req.params.id, req.body));
export const deleteEvaluation = handler((u, req) => qm.deleteEvaluation(u, req.params.id, req.body));
export const replyDispute     = handler((u, req) => qm.replyDispute(u, req.params.id, req.body));

export const report = handler((u, req) => qm.qualityReport(u, req.query || {}));

/** GET /api/quality/report/export?view=agents|queues|weeks|questions → text/csv */
export const exportReport = handler(async (u, req, res) => {
  const name = req.query?.view || 'agents';
  // Own keys only: "constructor", "__proto__", "toString" or a repeated ?view= are not views.
  const view = typeof name === 'string' && Object.hasOwn(qm.REPORT_VIEWS, name) ? qm.REPORT_VIEWS[name] : null;
  if (!view) throw new qm.QmError(400, 'view: agents, queues, weeks or questions', 'INVALID');
  const rep = await qm.qualityReport(u, req.query || {});
  // P7 (F-1a): who exported what (view, period, row count). Never scores or comments.
  await writeAudit({ actor: u.username, actorRole: u.role, action: 'REPORT_EXPORTED', entityType: 'report',
    entityId: `quality-${name}`, newValue: { type: `quality-${name}`, format: 'csv', from: rep.range?.from ?? null,
      to: rep.range?.to ?? null, rows: Array.isArray(rep[view.key]) ? rep[view.key].length : 0 } });
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="quality-${name}-${rep.range.from}-${rep.range.to}.csv"`);
  res.send(toCsv(view.columns, rep[view.key]));
  return undefined;
});
