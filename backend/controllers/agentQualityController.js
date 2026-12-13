import * as qm from '../services/qmService.js';
import { sendError } from './qualityController.js';

// QM1 — Agent Desk "My evaluations" (/api/agent-desk/evaluations, agent JWT).
// Always scoped to req.agentId from the token; drafts and deleted evaluations are never
// shown; there is no recording access here (owner decision 1).

const wrap = (fn) => async (req, res) => {
  try { return res.json(await fn(req)); } catch (err) { return sendError(res, err); }
};

export const list        = wrap((req) => qm.deskList(req.agentId, req.query || {}));
export const newCount    = wrap((req) => qm.deskNewCount(req.agentId));
export const detail      = wrap((req) => qm.deskDetail(req.agentId, req.params.id));
export const acknowledge = wrap((req) => qm.deskAcknowledge(req.agentId, req.params.id));
export const dispute     = wrap((req) => qm.deskDispute(req.agentId, req.params.id, req.body));
