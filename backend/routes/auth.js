import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { requireAuth } from '../middleware/auth.js';
import { login, me, logout } from '../controllers/authController.js';
import { createLoginLimiter } from '../middleware/loginLimiter.js';
import { mySessions, myEndOthers } from '../controllers/sessionsController.js';

const router = Router();

router.post('/login', createLoginLimiter({ idField: 'username' }), asyncHandler(login));
router.get('/me',     requireAuth, asyncHandler(me));
// 0d §8: ends this sign-in session (other devices stay signed in).
router.post('/logout', requireAuth, asyncHandler(logout));
// 0d PR 2a: my signed-in devices; sign out every other device (this one stays).
router.get('/sessions',             requireAuth, asyncHandler(mySessions));
router.post('/sessions/end-others', requireAuth, asyncHandler(myEndOthers));

export default router;
