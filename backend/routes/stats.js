import { Router } from 'express';
import { getDashboardStats, getQueueStats, getBusinessDate, getLiveAgents,
         getCallsTrend, getUtilizationToday } from '../controllers/statsController.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { maskCallerReplies } from '../services/callerMask.js';

const router = Router();
// F-1b D1: caller numbers in every reply are masked on the server without view_caller_id.
router.use(maskCallerReplies());
router.get('/dashboard',         asyncHandler(getDashboardStats));
router.get('/queues',            asyncHandler(getQueueStats));
router.get('/business-date',     asyncHandler(getBusinessDate));
router.get('/live-agents',       asyncHandler(getLiveAgents));
router.get('/calls-trend',       asyncHandler(getCallsTrend));
router.get('/utilization-today', asyncHandler(getUtilizationToday));

export default router;
