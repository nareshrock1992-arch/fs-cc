import morgan from 'morgan';

// Request log (morgan) with secrets taken out of the URL.
// M5 play / download tickets travel in `?t=…` because <audio> cannot send the sign-in
// token; a ticket in a log file could be replayed while it is valid. The `url` and
// `referrer` tokens are replaced so both standard formats ('combined', 'dev') keep their
// shape and only the ticket value becomes "[redacted]".
//
// CN-4: the line ends with `requestId=<id>` (set by middleware/requestId.js). With
// LOG_FORMAT=json each request is one JSON object instead: time, level, tag "http",
// msg, requestId, method, path (tickets redacted), status, duration_ms. Never request
// bodies, headers, tokens or passwords.

const TICKET_RE = /([?&]t=)[^&]*/g;

/** "/api/recordings/x/stream?t=abc&b=1" → "/api/recordings/x/stream?t=[redacted]&b=1" */
export function redactTickets(url) {
  if (typeof url !== 'string' || !url) return url;
  return url.replace(TICKET_RE, '$1[redacted]');
}

let tokensSet = false;
function setTokens() {
  if (tokensSet) return;
  tokensSet = true;
  morgan.token('url', (req) => redactTickets(req.originalUrl || req.url));
  morgan.token('referrer', (req) => redactTickets(req.headers?.referer || req.headers?.referrer));
}

/** Text: today's morgan line + " requestId=<id>" when the request has one. */
function textFormat(name) {
  const base = typeof morgan[name] === 'function' ? morgan[name] : morgan.compile(morgan[name]);
  return (tokens, req, res) => {
    const line = base(tokens, req, res);
    if (line == null || !req.id) return line;
    return `${line} requestId=${req.id}`;
  };
}

/** JSON: one object per request. */
function jsonFormat(tokens, req, res) {
  const status = res.headersSent ? res.statusCode : undefined;
  const ms = Number(tokens['response-time'](req, res));
  const entry = {
    time: new Date().toISOString(),
    level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
    tag: 'http',
    msg: 'request',
    requestId: req.id,
    method: req.method,
    path: redactTickets(req.originalUrl || req.url),
    status: status ?? null,
    duration_ms: Number.isFinite(ms) ? ms : null,
  };
  return JSON.stringify(entry);
}

// Prometheus scrapes /metrics every few seconds; successful scrapes are not logged.
const skipScrapes = (req, res) => req.path === '/metrics' && res.statusCode < 400;

/**
 * The request logger used by server.js. `options` go to morgan (tests pass a stream);
 * `options.logFormat` is 'text' (default) or 'json'.
 */
export function requestLogger(env, options = {}) {
  setTokens();
  const { logFormat, ...morganOptions } = options;
  const fmt = String(logFormat || '').trim().toLowerCase() === 'json'
    ? jsonFormat
    : textFormat(env === 'production' ? 'combined' : 'dev');
  return morgan(fmt, { skip: skipScrapes, ...morganOptions });
}
