import { Router } from 'express';
import { config } from '../config/index.js';
import { query } from '../db/pool.js';
import { eslApi, isConnected, checkQueueDrift } from '../services/eslService.js';
import { phoneStatusOf, getPhonePresence } from '../services/phonePresenceService.js';
import { makeGetSystemHealth } from '../services/systemHealthService.js';
import { getTtsStatus } from '../services/ttsService.js';

// OPS-10 — System health. Read-only. GET /api/system-health (admin sign-in, admins
// only) and GET /internal/v1/system-health (fs-enrs, X-Internal-Key; mounted in
// routes/internal.js). ?fresh=1 skips the 5-second cache ("Check again").

async function fetchUrl(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'manual' });
    return { ok: r.ok, status: r.status };
  } catch { return { ok: false, status: null }; }
  finally { clearTimeout(t); }
}

export const getSystemHealth = makeGetSystemHealth({
  config, query, eslApi, isConnected, checkQueueDrift, phoneStatusOf, getPhonePresence, fetchUrl, getTtsStatus,
});

export async function systemHealthHandler(req, res) {
  const data = await getSystemHealth({ fresh: req.query?.fresh === '1' });
  res.set('Cache-Control', 'no-store');
  res.json(data);
}

export function adminOnly(req, res, next) {
  if (req.user?.role === 'admin') return next();
  return res.status(403).json({ error: 'Only admins can see system health' });
}

const router = Router();
router.get('/', adminOnly, (req, res, next) => systemHealthHandler(req, res).catch(next));
export default router;
