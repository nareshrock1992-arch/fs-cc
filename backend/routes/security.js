import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireSupervisor } from '../middleware/auth.js';
import { listSessions, getSession, endSession, endPersonSessions } from '../controllers/sessionsController.js';

// 0d PR 2a — Security → Active sessions. Staff only (mounted after requireAuth); what each caller
// sees and may end is decided in the handlers (§2.8: admin all, change_agent_state = desk sessions + own).
const router = Router();
router.use(requireSupervisor);
router.get('/sessions',                          asyncHandler(listSessions));
router.get('/sessions/:sid',                     asyncHandler(getSession));
router.post('/sessions/:sid/end',                asyncHandler(endSession));
router.post('/people/:kind/:id/end-sessions',    asyncHandler(endPersonSessions));

export default router;
