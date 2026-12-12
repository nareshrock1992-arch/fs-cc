import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import * as users from '../controllers/usersController.js';
import { makeGetUserQueues, makePutUserQueues } from '../controllers/recordingsController.js';

const router = Router();

// All user-management endpoints require a valid JWT AND admin role
router.use(requireAuth, requireAdmin);

router.get('/',               asyncHandler(users.listUsers));
router.post('/',              asyncHandler(users.createUser));
router.put('/:id',            asyncHandler(users.updateUser));
router.delete('/:id',         asyncHandler(users.deleteUser));
router.post('/:id/reset-password', asyncHandler(users.resetPassword));
router.patch('/:id/permissions',   asyncHandler(users.updatePermissions));
router.put('/:id/monitor-extension', asyncHandler(users.setMonitorExtension));
// M5: which queues' recordings a supervisor may play.
router.get('/:id/queues',          asyncHandler(makeGetUserQueues()));
router.put('/:id/queues',          asyncHandler(makePutUserQueues()));

export default router;
