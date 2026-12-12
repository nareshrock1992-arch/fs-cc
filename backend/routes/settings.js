import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireAdmin } from '../middleware/auth.js';
import { makeGetRecordingSettings, makePutRecordingSettings } from '../controllers/recordingsController.js';

// System settings (admins). requireAuth is applied globally in server.js.
const router = Router();

// M5: how long call recordings are kept (1–3650 days or forever) + recording overview.
router.get('/recording', requireAdmin, asyncHandler(makeGetRecordingSettings()));
router.put('/recording', requireAdmin, asyncHandler(makePutRecordingSettings()));

export default router;
