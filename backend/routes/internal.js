import { Router } from 'express';
import * as ic from '../controllers/internalController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireInternalKey } from '../middleware/internalKey.js';
import { systemHealthHandler } from './systemHealth.js';

// M4c — internal API for fs-enrs. Mounted at /internal/v1 in server.js, outside the
// /api staff login; every route needs X-Internal-Key (FSCC_INTERNAL_API_KEY).
const router = Router();

router.use(requireInternalKey);
router.get('/schedules',              asyncHandler(ic.listSchedules));
router.get('/schedules/:id/status',   asyncHandler(ic.scheduleStatus));
router.put('/schedule-usage/:app',    asyncHandler(ic.replaceUsage));
// OPS-10: the same read-only system health the fs-cc admin sees, for the fs-enrs admin page.
router.get('/system-health',          asyncHandler(systemHealthHandler));

export default router;
