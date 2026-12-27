import { Router } from 'express';
import { requireAgentAuth } from '../middleware/auth.js';
import { asyncHandler }     from '../utils/asyncHandler.js';
import * as desk from '../controllers/agentDeskController.js';
import * as wrapupDesk from '../controllers/agentWrapupController.js';
import { agentColleagues } from '../controllers/agentColleaguesController.js';
import { agentCallerHistory } from '../controllers/agentCallerHistoryController.js';
import { agentCallContext } from '../controllers/agentCallContextController.js';
import * as callbacksDesk from '../controllers/agentCallbacksController.js';
import * as qualityDesk from '../controllers/agentQualityController.js';
import { createLoginLimiter } from '../middleware/loginLimiter.js';
import { config } from '../config/index.js';
import { modeAllowsWebrtc } from '../utils/telephony.js';
import { createAgentRateLimiter } from '../services/relayTicketStore.js';
import { agentSessions, agentEndOthers } from '../controllers/sessionsController.js';

const router = Router();

// Public — no JWT required
router.post('/login', createLoginLimiter({ idField: 'agent_id' }), asyncHandler(desk.agentLogin));

// Agent-authenticated routes (require role:'agent' JWT)
router.use(requireAgentAuth);
router.get('/me',          asyncHandler(desk.agentMe));
router.post('/status',     asyncHandler(desk.agentSetStatus));
// 0d §8: the desk's own Sign out (ends this desk session; F-1b 409 on the last one during a call)
router.post('/logout',     asyncHandler(desk.agentLogout));
// 0d PR 2a: my signed-in desks; sign out every other desk (this one stays, status unchanged).
router.get('/sessions',             asyncHandler(agentSessions));
router.post('/sessions/end-others', asyncHandler(agentEndOthers));
router.get('/queues',      asyncHandler(desk.agentQueues));
router.get('/calls',       asyncHandler(desk.agentCalls));
router.get('/performance', asyncHandler(desk.agentPerformance));
router.get('/esl-status',  asyncHandler(desk.eslStatus));
// Colleagues directory with live presence (M8; read-only, agent JWT)
router.get('/colleagues',  asyncHandler(agentColleagues));
// Caller history for the number on the agent's call (M8 part 2; read-only, agent JWT)
router.get('/caller-history', createAgentRateLimiter({ max: 60, windowMs: 60_000, message: 'Too many caller history requests. Try again shortly.' }),
  asyncHandler(agentCallerHistory));
// Caller context on ring: queue, IVR choices, wait (M8 S1; read-only; only calls offered to / answered by me)
router.get('/calls/:callUuid/context', createAgentRateLimiter({ max: 60, windowMs: 60_000, message: 'Too many call context requests. Try again shortly.' }),
  asyncHandler(agentCallContext));
// Callbacks (M8 part 3a): own + own-queue callbacks only; preview dialling, no auto-dial
const callbackLimit = createAgentRateLimiter({ max: 60, windowMs: 60_000, message: 'Too many callback requests. Try again shortly.' });
router.get('/callbacks',              callbackLimit, asyncHandler(callbacksDesk.agentCallbacks));
router.post('/callbacks',             callbackLimit, asyncHandler(callbacksDesk.agentCreateCallback));
router.post('/callbacks/:id/claim',   callbackLimit, asyncHandler(callbacksDesk.agentClaimCallback));
router.post('/callbacks/:id/attempt', callbackLimit, asyncHandler(callbacksDesk.agentRecordAttempt));
router.post('/callbacks/:id/cancel',  callbackLimit, asyncHandler(callbacksDesk.agentCancelCallback));

// Browser phone (CP3). The route does not exist at all for EXTERNAL_PBX customers.
if (modeAllowsWebrtc(config.telephony?.mode)) {
  router.post('/webrtc/ticket', createAgentRateLimiter({ max: 10, windowMs: 60_000 }),
    asyncHandler(desk.agentWebrtcTicket));
  router.post('/webrtc/page-reload', createAgentRateLimiter({ max: 5, windowMs: 60_000 }),
    asyncHandler(desk.agentWebrtcPageReload));
}

// Break management (agent-facing)
router.get('/break-codes',   asyncHandler(desk.agentBreakCodes));
router.get('/break-history', asyncHandler(desk.agentBreakHistory));

// Wrap-up outcome + notes and "Ready now" (M1; agent-scoped — always req.agentId)
router.get('/wrapup',                  asyncHandler(wrapupDesk.agentWrapups));
router.post('/wrapup/ready',           asyncHandler(wrapupDesk.agentReadyNow));
router.post('/calls/:callUuid/wrapup', asyncHandler(wrapupDesk.agentSaveWrapup));

// Call history (agent-scoped — always req.agentId)
router.get('/call-history',           asyncHandler(desk.agentCallHistory));
router.get('/call-history/:callUuid', asyncHandler(desk.agentCallHistoryDetail));

// QM1 "My evaluations" (agent-scoped — always req.agentId; score and comments only, no recordings)
const qualityLimit = createAgentRateLimiter({ max: 60, windowMs: 60_000, message: 'Too many requests. Try again shortly.' });
router.get('/evaluations',                  qualityLimit, asyncHandler(qualityDesk.list));
router.get('/evaluations/new-count',        qualityLimit, asyncHandler(qualityDesk.newCount));
router.get('/evaluations/:id',              qualityLimit, asyncHandler(qualityDesk.detail));
router.post('/evaluations/:id/acknowledge', qualityLimit, asyncHandler(qualityDesk.acknowledge));
router.post('/evaluations/:id/dispute',     qualityLimit, asyncHandler(qualityDesk.dispute));

export default router;
