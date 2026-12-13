// CN-4 — every request gets an ID so one request can be followed across log lines
// (and across several backend copies behind a load balancer).
// An incoming X-Request-Id is reused only when it is a safe short token
// (≤ 64 chars of A-Z a-z 0-9 . _ -); anything else is replaced by a new UUID, so a
// caller can never inject text into our logs. The ID is echoed in the response
// header and kept in the request context for app log lines (utils/logger.js).

import { randomUUID } from 'node:crypto';
import { runWithRequestContext } from '../utils/logger.js';

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The incoming ID if it is safe, otherwise a new UUID. */
export function pickRequestId(incoming) {
  return (typeof incoming === 'string' && SAFE_ID.test(incoming)) ? incoming : randomUUID();
}

export function requestId(req, res, next) {
  const id = pickRequestId(req.headers['x-request-id']);
  req.id = id;
  res.setHeader('X-Request-Id', id);
  runWithRequestContext({ requestId: id }, next);
}
