import { Router } from 'express';
import * as queues from '../controllers/queuesController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireAdmin } from '../middleware/auth.js';
import { checkQueueDrift } from '../services/eslService.js';
import { writeAndReloadXml, generateCallcenterXml } from '../utils/queueXml.js';
import { getCallbackSettings, putCallbackSettings } from '../controllers/callbacksController.js';
import { getQueueHours, putQueueHours } from '../controllers/schedulesController.js';
import { getQueueOverflow, putQueueOverflow } from '../controllers/overflowController.js';
import { writeAudit, staffActor } from '../services/auditService.js';

const router = Router();

// Read-only — requireAuth is applied globally in server.js; no extra guard needed.
router.get('/',           asyncHandler(queues.listQueues));
// UI-1: settings saved in the database but not (yet) running in FreeSWITCH.
router.get('/drift',      asyncHandler(async (_req, res) => res.json(await checkQueueDrift())));
// BUG-005: fixed paths must come before /:queueName.
router.get('/preview-xml', requireAdmin, asyncHandler(async (_req, res) => {
  res.type('text/xml').send(await generateCallcenterXml());
}));
// P7 (F-1a): "Applied queue configuration to FreeSWITCH" goes to the activity log with
// the result (no file content or paths: kept <settings> may hold credentials).
export function configAppliedSummary(out) {
  if (!out?.written) return { result: 'failed', reason: out?.reason ?? 'not written' };
  const liveFailed = (out.live || []).filter((r) => r && r.ok === false).map((r) => r.name);
  const ok = out.reloaded === true && !out.reloadError && liveFailed.length === 0;
  return {
    result: ok ? 'ok' : 'failed', reloaded: out.reloaded === true,
    ...(out.reloadError ? { reason: out.reloadError } : {}),
    ...(liveFailed.length ? { queues_not_live: liveFailed } : {}),
  };
}
router.post('/export-xml', requireAdmin, asyncHandler(async (req, res) => {
  let out;
  try {
    out = await writeAndReloadXml();
  } catch (err) {
    await writeAudit({ ...staffActor(req), action: 'QUEUE_CONFIG_APPLIED', entityType: 'queue', entityId: null,
      newValue: { result: 'failed', reason: 'error' } });
    throw err;
  }
  await writeAudit({ ...staffActor(req), action: 'QUEUE_CONFIG_APPLIED', entityType: 'queue', entityId: null,
    newValue: configAppliedSummary(out) });
  res.json(out);
}));
router.get('/:queueName', asyncHandler(queues.getQueue));
// M8 part 3a: callback rules per queue (read: any staff user; change: admin).
router.get('/:queueName/callback-settings', asyncHandler(getCallbackSettings));
// M4a: opening hours per queue (read: any staff user; change: admin). Saved only until 4b.
router.get('/:queueName/hours',             asyncHandler(getQueueHours));
// When the queue lets a caller go (no agent / nobody answered): retries, then a final step.
router.get('/:queueName/overflow',          asyncHandler(getQueueOverflow));

// Admin-only mutations
router.post('/',                             requireAdmin, asyncHandler(queues.createQueue));
router.put('/:queueName',                    requireAdmin, asyncHandler(queues.updateQueue));
router.delete('/:queueName',                 requireAdmin, asyncHandler(queues.deleteQueue));
router.post('/:queueName/tiers',             requireAdmin, asyncHandler(queues.addTier));
router.put('/:queueName/tiers/:agentId',     requireAdmin, asyncHandler(queues.setTier));
router.delete('/:queueName/tiers/:agentId',  requireAdmin, asyncHandler(queues.removeTier));
router.put('/:queueName/callback-settings',   requireAdmin, asyncHandler(putCallbackSettings));
router.put('/:queueName/hours',               requireAdmin, asyncHandler(putQueueHours));
router.put('/:queueName/overflow',            requireAdmin, asyncHandler(putQueueOverflow));

export default router;
