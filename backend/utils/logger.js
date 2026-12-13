// CN-4 — small logging helper: request context + LOG_FORMAT (text | json).
//
// text (default): console output stays exactly as before; nothing is wrapped.
// json: installLogFormat('json') wraps console.log/info/warn/error/debug once at
//   start-up so every app line becomes one JSON object:
//   {"time","level","tag","msg","requestId"}. The existing "[tag]" prefix becomes `tag`.
//   The request ID comes from the request context (AsyncLocalStorage), so app lines
//   written while serving a request carry the same ID as the request log line.
// Recording tickets (?t=…) are blanked in JSON messages too (M5).

import { AsyncLocalStorage } from 'node:async_hooks';
import { format } from 'node:util';
import { redactTickets } from '../middleware/requestLog.js';

export const LOG_FORMATS = ['text', 'json'];

const context = new AsyncLocalStorage();

/** Run `fn` with a request context ({ requestId }). */
export function runWithRequestContext(store, fn) {
  return context.run(store, fn);
}

/**
 * Run `fn` with NO request context. For long-lived things that may first be created
 * while a request is served (a new DB pool connection, a reconnect timer): their
 * later callbacks would otherwise log with that first request's ID forever.
 */
export function outsideRequestContext(fn) {
  return context.exit(fn);
}

/** The request ID of the request being served, or undefined outside a request. */
export function currentRequestId() {
  return context.getStore()?.requestId;
}

/** "json" or "text" (anything else → text). */
export function normalizeLogFormat(value) {
  const v = String(value || '').trim().toLowerCase();
  return LOG_FORMATS.includes(v) ? v : 'text';
}

const TAG_RE = /^\[([A-Za-z0-9_.:-]{1,40})\]\s*/;

/** One JSON log line (no trailing newline). */
export function jsonLine(level, args) {
  let msg = format(...args);
  let tag;
  const m = TAG_RE.exec(msg);
  if (m) { tag = m[1]; msg = msg.slice(m[0].length); }
  const entry = { time: new Date().toISOString(), level };
  if (tag) entry.tag = tag;
  entry.msg = redactTickets(msg);
  const requestId = currentRequestId();
  if (requestId) entry.requestId = requestId;
  return JSON.stringify(entry);
}

const LEVELS = { log: 'info', info: 'info', debug: 'debug', warn: 'warn', error: 'error' };
let original = null;

/**
 * Install the log format once at start-up. 'text' leaves console untouched.
 * `streams` is for tests ({ out, err } with a write(line) method).
 */
export function installLogFormat(fmt, streams = { out: process.stdout, err: process.stderr }) {
  if (normalizeLogFormat(fmt) !== 'json' || original) return;
  original = {};
  for (const [method, level] of Object.entries(LEVELS)) {
    original[method] = console[method];
    const stream = (level === 'warn' || level === 'error') ? streams.err : streams.out;
    console[method] = (...args) => {
      let line;
      try { line = jsonLine(level, args); } catch { line = JSON.stringify({ time: new Date().toISOString(), level, msg: '[unprintable log message]' }); }
      stream.write(line + '\n');
    };
  }
}

/** true once LOG_FORMAT=json is installed (app lines then carry requestId themselves). */
export function jsonLogsInstalled() {
  return original !== null;
}

/** Put the original console back (tests). */
export function uninstallLogFormat() {
  if (!original) return;
  for (const [method, fn] of Object.entries(original)) console[method] = fn;
  original = null;
}
