/**
 * Request log: M5 recording tickets (?t=…) never reach the server log.
 * Run: cd backend && npx vitest run src/__tests__/unit/requestLog.test.js
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import { redactTickets, requestLogger } from '../../../middleware/requestLog.js';

const SECRET = 'Zx9-secret_TICKET_value';

describe('redactTickets', () => {
  it('blanks t= in the query (first or later parameter), keeps everything else', () => {
    expect(redactTickets(`/api/recordings/u/stream?t=${SECRET}`)).toBe('/api/recordings/u/stream?t=[redacted]');
    expect(redactTickets(`/x?a=1&t=${SECRET}&b=2`)).toBe('/x?a=1&t=[redacted]&b=2');
    expect(redactTickets('/x?t=')).toBe('/x?t=[redacted]');
    expect(redactTickets('/api/agents?team=1&at=5')).toBe('/api/agents?team=1&at=5');   // other names untouched
    expect(redactTickets('/api/health')).toBe('/api/health');
    expect(redactTickets(undefined)).toBeUndefined();
  });
});

describe('requestLogger (morgan) on a real request', () => {
  let server; let port; const lines = { combined: [], dev: [] };
  beforeAll(async () => {
    const app = express();
    app.use('/c', requestLogger('production', { stream: { write: (l) => lines.combined.push(l) } }));
    app.use('/d', requestLogger('development', { stream: { write: (l) => lines.dev.push(l) } }));
    app.get(/.*/, (_req, res) => res.status(206).send('ok'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    port = server.address().port;
  });
  afterAll(() => server?.close());
  const get = (p, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('combined format: same line shape, ticket replaced (URL and referrer)', async () => {
    await get(`/c/api/recordings/0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f/stream?t=${SECRET}`, { referer: `http://portal/x?t=${SECRET}` });
    await settle();
    const line = lines.combined.join('');
    expect(line).not.toContain(SECRET);
    expect(line).toMatch(/"GET \/c\/api\/recordings\/0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f\/stream\?t=\[redacted\] HTTP\/1\.1" 206 /);
    expect(line).toContain('"http://portal/x?t=[redacted]"');
  });
  it('dev format: ticket replaced', async () => {
    await get(`/d/api/recordings/x/download?t=${SECRET}&n=1`);
    await settle();
    const line = lines.dev.join('');
    expect(line).not.toContain(SECRET);
    expect(line).toContain('/d/api/recordings/x/download?t=[redacted]&n=1');
  });
});
