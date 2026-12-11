/**
 * Queues page "Apply to FreeSWITCH" (POST /queues/export-xml): when the queue file
 * cannot be written the admin gets plain words, no full path and no file content,
 * and FreeSWITCH gets no reloadxml / queue commands.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('../../../services/eslService.js', () => ({ eslApi: vi.fn() }));
vi.mock('../../../config/index.js', () => ({ config: { fs: { confPath: null } } }));

const { writeAndReloadXml, describeWriteError } = await import('../../../utils/queueXml.js');

const failingFs = (code) => ({
  stat: async () => ({ isDirectory: () => true }),
  readFile: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
  writeFile: async () => { const e = new Error(`${code}: /secret/dir/autoload_configs/x`); e.code = code; throw e; },
  rename: async () => {}, unlink: async () => {}, readdir: async () => [], chmod: async () => {},
});

describe('queue export — write failures in plain words', () => {
  it('permission denied: plain reason, no path, no xml, no FreeSWITCH commands after the write', async () => {
    const calls = [];
    const r = await writeAndReloadXml({ confPath: '/secret/dir', fsImpl: failingFs('EACCES'),
      esl: async (c) => { calls.push(c); return '+OK'; } });
    expect(r).toEqual({ written: false, reason: expect.stringMatching(/^Permission denied writing callcenter\.conf\.xml/) });
    expect(JSON.stringify(r)).not.toContain('/secret/dir');
    expect(calls.filter((c) => c === 'reloadxml' || /queue (load|reload|unload)/.test(c))).toEqual([]);
  });
  it('unknown config folder answers with a reason and no xml', async () => {
    const r = await writeAndReloadXml({ confPath: null, esl: async () => { throw new Error('ESL not connected'); } });
    expect(r).toEqual({ written: false, reason: expect.stringMatching(/unknown/) });
  });
  it('describeWriteError covers the usual codes', () => {
    expect(describeWriteError({ code: 'EROFS' })).toMatch(/read-only/);
    expect(describeWriteError({ code: 'ENOSPC' })).toMatch(/disk space/);
    expect(describeWriteError({ code: 'EIO' })).toBe('Could not write callcenter.conf.xml (EIO).');
  });
});
