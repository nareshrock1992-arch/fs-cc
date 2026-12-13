// API error handler (moved from server.js for CN-4, behaviour unchanged except the
// request ID): the log line carries the request ID, and 5xx JSON bodies include
// `requestId` so a user can quote it to support.

import { currentRequestId, jsonLogsInstalled } from '../utils/logger.js';

export function createErrorHandler({ env }) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const status = err.status || 500;
    const requestId = req.id;
    // JSON logs already carry requestId as a field when the context holds it — no copy in msg.
    const inMsg = requestId && !(jsonLogsInstalled() && currentRequestId() === requestId);
    console.error('[api]', err.message || err, ...(inMsg ? [`requestId=${requestId}`] : []));
    // Never leak internal (e.g. raw SQL/driver) error text to clients on a 5xx in
    // production; intentional 4xx messages (validation/not-found/conflict) are
    // still surfaced so clients get actionable feedback.
    const clientMessage = (status >= 500 && env === 'production')
      ? 'Internal server error'
      : (err.message || 'Internal server error');
    const body = { error: clientMessage };
    if (status >= 500 && requestId) body.requestId = requestId;
    res.status(status).json(body);
  };
}
