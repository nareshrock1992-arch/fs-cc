import { Router } from 'express';
import * as calls from '../controllers/callsController.js';
import { forceHangup } from '../controllers/callControlController.js';
import * as monitor from '../controllers/monitorController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireSupervisor, requirePermission } from '../middleware/auth.js';
import { maskCallerReplies } from '../services/callerMask.js';

const router = Router();
// F-1b D1: caller numbers in every reply are masked on the server without view_caller_id.
router.use(maskCallerReplies());

// Active calls (waiting in queue + bridged to agent)
router.get('/live', asyncHandler(calls.listLiveCalls));

// Active IVR / pre-queue callers (live, observed, pre-mod_callcenter).
// Supervisor-only; caller identifier is masked by default.
router.get('/prequeue', requireSupervisor, asyncHandler(calls.listPreQueueCalls));

// Live queue snapshot direct from mod_callcenter (bypasses DB)
router.get('/live/:queueName/members', asyncHandler(calls.getQueueMembersLive));

// Supervisor: end a call stuck in FreeSWITCH (audited, BUG-007)
router.post('/:callUuid/force-hangup', requireSupervisor, asyncHandler(forceHangup));

// M3: supervisor monitoring — listen / whisper / barge (audited)
router.get('/monitor/current',       requireSupervisor, asyncHandler(monitor.currentMonitor));
router.post('/:callUuid/monitor',    requireSupervisor, asyncHandler(monitor.startMonitor));
router.put('/:callUuid/monitor',     requireSupervisor, asyncHandler(monitor.setMonitorMode));
router.delete('/:callUuid/monitor',  requireSupervisor, asyncHandler(monitor.stopMonitor));

// Recent ended calls. F-1b: reports permission (was: any login); numbers masked by server.js.
router.get('/recent', requirePermission('view_reports'), asyncHandler(calls.listRecentCalls));

export default router;
