import pg from 'pg';
import { config } from '../config/index.js';
import { outsideRequestContext } from '../utils/logger.js';

const { Pool, Client } = pg;

// CN-4: the pool opens new connections lazily, often while serving a request. Open
// them outside the request context, so a connection's socket callbacks (and anything
// they log, e.g. the pool 'error' line) never carry that first request's ID.
export class ContextFreeClient extends Client {
  connect(callback) {
    return outsideRequestContext(() => super.connect(callback));
  }
}

export const pool = new Pool({ ...config.db, Client: ContextFreeClient });

pool.on('error', (err) => {
  console.error('[db] unexpected error on idle client', err);
});

export async function query(text, params) {
  const start = Date.now();
  const res   = await pool.query(text, params);
  const ms    = Date.now() - start;
  if (ms > 500) {
    console.warn(`[db] slow query (${ms}ms): ${text.slice(0, 120)}`);
  }
  return res;
}

// Pre-establish the first pool connection at server start so the first real
// query (e.g. from pushToFreeSWITCH) does not pay the TCP handshake cost.
export async function warmPool() {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    console.log('[db] pool warmed up');
  } finally {
    client.release();
  }
}
