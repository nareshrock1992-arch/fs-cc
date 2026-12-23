import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import * as quality from '../controllers/qualityController.js';
import { maskCallerReplies } from '../services/callerMask.js';

// QM1 quality scoring (portal). Mounted after the global requireAuth, so agent
// tokens are refused (403) before any handler runs. Role, permissions and queues are
// checked per handler from the database (qmService.loadStaff): out-of-scope calls
// and evaluations answer 404, like recordings.

const router = Router();
// F-1b D1: caller numbers in every reply are masked on the server without view_caller_id.
router.use(maskCallerReplies());

router.get('/forms',                      asyncHandler(quality.listForms));
router.post('/forms',                     asyncHandler(quality.createForm));
router.get('/forms/:id',                  asyncHandler(quality.getForm));
router.put('/forms/:id',                  asyncHandler(quality.updateForm));
router.delete('/forms/:id',               asyncHandler(quality.deleteForm));
router.post('/forms/:id/publish',         asyncHandler(quality.publishForm));
router.post('/forms/:id/retire',          asyncHandler(quality.retireForm));
router.delete('/forms/:id/draft',         asyncHandler(quality.discardDraft));
router.get('/forms/:id/versions/:version', asyncHandler(quality.getFormVersion));

router.get('/calls/:callUuid',            asyncHandler(quality.callForScoring));

router.get('/evaluations',                asyncHandler(quality.listEvaluations));
router.post('/evaluations',               asyncHandler(quality.createEvaluation));
router.get('/evaluations/:id',            asyncHandler(quality.getEvaluation));
router.put('/evaluations/:id',            asyncHandler(quality.updateEvaluation));
router.delete('/evaluations/:id',         asyncHandler(quality.deleteEvaluation));
router.post('/evaluations/:id/dispute-reply', asyncHandler(quality.replyDispute));

router.get('/report',                     asyncHandler(quality.report));
router.get('/report/export',              asyncHandler(quality.exportReport));

export default router;
