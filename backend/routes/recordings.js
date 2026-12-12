import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireAuth } from '../middleware/auth.js';
import { makeIssueTicket, makeServe, makeSetHold } from '../controllers/recordingsController.js';

// M5 call recording. Mounted in server.js BEFORE the global requireAuth, because
// <audio> cannot send the sign-in token: stream/download are authorised by a
// short-lived ticket (?t=) that a signed-in request got from /ticket.
// The ticket and hold routes run requireAuth themselves (agent tokens refused as today).

const router = Router();

router.post('/:callUuid/ticket', requireAuth, asyncHandler(makeIssueTicket()));
router.put('/:callUuid/hold',    requireAuth, asyncHandler(makeSetHold()));
router.get('/:callUuid/stream',   asyncHandler(makeServe('stream')));
router.get('/:callUuid/download', asyncHandler(makeServe('download')));

export default router;
