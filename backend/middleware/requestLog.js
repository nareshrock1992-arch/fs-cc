import morgan from 'morgan';

// Request log (morgan) with secrets taken out of the URL.
// M5 play / download tickets travel in `?t=…` because <audio> cannot send the sign-in
// token; a ticket in a log file could be replayed while it is valid. The `url` and
// `referrer` tokens are replaced so both standard formats ('combined', 'dev') keep their
// shape and only the ticket value becomes "[redacted]".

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

/** The request logger used by server.js. `options` go to morgan (tests pass a stream). */
export function requestLogger(env, options = {}) {
  setTokens();
  return morgan(env === 'production' ? 'combined' : 'dev', options);
}
