/**
 * Queue announcements: typed text → Piper wav files (ttsService) and
 * "you are caller number N" (positionAnnouncer).
 * Run: cd backend && npx vitest run src/__tests__/unit/queueAnnouncements.test.js
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ttsTextError, ttsFileName, positionTexts, positionText, createTtsSync, synthesize, POSITION_MAX,
  orderTexts, piperUnreachable, TTS_PRIORITY, TIMEOUT_MS,
} from '../../../services/ttsService.js';
import { config } from '../../../config/index.js';
import { waitingOrder, positionFile, createPositionAnnouncer } from '../../../services/positionAnnouncer.js';
import { renderOverflowFile, DEFAULT_OVERFLOW } from '../../../services/overflowFileService.js';

const quiet = { log: () => {}, error: () => {} };
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)]);

describe('typed announcement text', () => {
  it('checks text in plain words; {n} only for the position text', () => {
    expect(ttsTextError('All our agents are busy. Please stay on the line!')).toBeNull();
    expect(ttsTextError('')).toBeNull();
    expect(ttsTextError('<speak>')).toMatch(/letters, digits/);
    expect(ttsTextError('x'.repeat(301))).toMatch(/300/);
    expect(ttsTextError('You are number {n}')).toMatch(/only works/);
    expect(ttsTextError('You are next', { position: true })).toMatch(/Put \{n\}/);
    expect(ttsTextError('Sie sind Anrufer Nummer {n}.', { position: true })).toBeNull();
  });
  it('same text, voice and rate → same file; different → different', () => {
    const a = ttsFileName('Hello  there', { voice: 'v', sampleRate: 8000 });
    expect(a).toMatch(/^tts_[0-9a-f]{20}\.wav$/);
    expect(ttsFileName('Hello there', { voice: 'v', sampleRate: 8000 })).toBe(a);
    expect(ttsFileName('Hello there', { voice: 'w', sampleRate: 8000 })).not.toBe(a);
  });
  it('position template expands for 1..POSITION_MAX', () => {
    const t = positionTexts('You are caller number {n}.');
    expect(t).toHaveLength(POSITION_MAX);
    expect(t[3]).toBe('You are caller number 4.');
    expect(positionTexts(null)).toEqual([]);
  });
  it('overflow file uses the Piper file for typed text, else the recording', () => {
    const txt = renderOverflowFile('q', { ...DEFAULT_OVERFLOW, enabled: true, announce_text: 'Busy', announce_message: 'x.wav',
      final_message: 'bye.wav' }, (t) => `tts_${t}.wav`);
    expect(txt).toContain('announce=tts_Busy.wav\n');
    expect(txt).toContain('final_message=bye.wav\n');
  });
});

describe('Piper call', () => {
  it('posts text, voice and rate; returns the wav', async () => {
    let sent;
    const fetchImpl = async (url, opts) => { sent = { url, body: JSON.parse(opts.body) };
      return { ok: true, arrayBuffer: async () => WAV }; };
    const buf = await synthesize('Hi', { url: 'http://piper:5000', voice: 'v1', sampleRate: 8000, fetchImpl });
    expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
    expect(sent).toEqual({ url: 'http://piper:5000/synthesize', body: { text: 'Hi', voice: 'v1', sample_rate: 8000, channels: 1 } });
  });
  it('errors in plain words', async () => {
    await expect(synthesize('Hi', { url: null })).rejects.toThrow(/PIPER_URL/);
    await expect(synthesize('Hi', { url: 'http://p', fetchImpl: async () => ({ ok: false, status: 503 }) })).rejects.toThrow(/HTTP 503/);
    await expect(synthesize('Hi', { url: 'http://p', fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from('nope') }) }))
      .rejects.toThrow(/wav/);
  });
});

describe('TTS sync', () => {
  const tmp = [];
  afterEach(async () => { for (const d of tmp.splice(0)) await fsp.rm(d, { recursive: true, force: true }); });

  it('makes missing files, keeps existing ones, removes unused ones', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-tts-')); tmp.push(dir);
    await fsp.mkdir(path.join(dir, 'sounds'));
    const name = (t) => `tts_${Buffer.from(t).toString('hex')}.wav`;
    await fsp.writeFile(path.join(dir, 'sounds', name('Keep')), 'old');
    await fsp.writeFile(path.join(dir, 'sounds', name('Gone')), 'old');
    await fsp.writeFile(path.join(dir, 'sounds', 'my_recording.wav'), 'x');
    const made = [];
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', loadTexts: async () => ['Keep', 'New one', 'New one'],
      synth: async (t) => { made.push(t); return WAV; }, fileName: name, log: quiet });
    await s.syncAll();
    expect(made).toEqual(['New one']);
    expect((await fsp.readdir(path.join(dir, 'sounds'))).sort()).toEqual([name('Keep'), name('New one'), 'my_recording.wav'].sort());
    expect(s.getStatus()).toMatchObject({ enabled: true, ok: true, pending: 0, made: 1 });
  });
  it('Piper down → stops early, says so, tries again next time; off without PIPER_URL', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-tts-')); tmp.push(dir);
    let calls = 0;
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', loadTexts: async () => ['A', 'B', 'C'],
      synth: async () => { calls += 1; throw new Error('fetch failed'); }, fileName: (t) => `tts_${t}.wav`, log: quiet });
    await s.syncAll();
    expect(calls).toBe(1);
    expect(s.getStatus()).toMatchObject({ ok: false });
    expect(s.getStatus().error).toMatch(/could not be made yet/);
    s.stop();
    const off = createTtsSync({ getDir: () => dir, getUrl: () => null, loadTexts: async () => { throw new Error('x'); } });
    await off.syncAll();
    expect(off.getStatus().enabled).toBe(false);
  });
});

describe('TTS sync: order, slow phrases, retry (lab 2026-12-12: notice never made)', () => {
  const tmp = [];
  const P = TTS_PRIORITY;
  const mkdir = async () => { const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-tts-')); tmp.push(d); return d; };
  const name = (t) => `tts_${Buffer.from(t).toString('hex')}.wav`;
  const SLOW = () => new Error('Piper took longer than 60 s');
  afterEach(async () => {
    vi.useRealTimers();
    for (const d of tmp.splice(0)) await fsp.rm(d, { recursive: true, force: true });
  });

  it('default timeout is 60 s; PIPER_TIMEOUT_MS is read by the config', () => {
    expect(TIMEOUT_MS).toBe(60000);
    if (!process.env.PIPER_TIMEOUT_MS) expect(config.piper.timeoutMs).toBe(60000);
  });
  it('orders notices, then overflow, then positions; duplicates once at their most important place', () => {
    expect(orderTexts([
      { text: 'Pos 1', priority: P.position }, { text: 'Busy', priority: P.overflow }, 'plain',
      { text: 'Recorded  call', priority: P.notice }, { text: 'Busy', priority: P.position }, { text: '', priority: P.notice }, null,
    ])).toEqual(['Recorded call', 'Busy', 'Pos 1', 'plain']);
  });
  it('makes the recording notice first even when it is listed last', async () => {
    const dir = await mkdir(); const made = [];
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', fileName: name, log: quiet,
      loadTexts: async () => [
        { text: 'Busy', priority: P.overflow },
        ...positionTexts('You are number {n}').map((text) => ({ text, priority: P.position })),
        { text: 'This call may be recorded', priority: P.notice },
      ],
      synth: async (t) => { made.push(t); return WAV; } });
    await s.syncAll();
    expect(made[0]).toBe('This call may be recorded');
    expect(made[1]).toBe('Busy');
    expect(made).toHaveLength(2 + POSITION_MAX);
    s.stop();
  });
  it('one slow phrase does not stop the rest; it is pending and tried again by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dir = await mkdir(); const tries = [];
    let slow = true;
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', fileName: name, log: quiet,
      loadTexts: async () => ['A', 'B', 'C'],
      synth: async (t) => { tries.push(t); if (t === 'B' && slow) throw SLOW(); return WAV; } });
    await s.syncAll();
    expect(tries).toEqual(['A', 'B', 'C']);
    const st = s.getStatus();
    expect(st).toMatchObject({ ok: false, pending: 1, made: 2 });
    expect(Date.parse(st.next_retry_at) - Date.now()).toBe(30000);
    slow = false;
    await vi.advanceTimersByTimeAsync(30000);
    await vi.waitFor(() => expect(s.getStatus()).toMatchObject({ ok: true, pending: 0, made: 3 }));
    expect(tries).toEqual(['A', 'B', 'C', 'B']);
    expect(s.getStatus().next_retry_at).toBeNull();
    expect((await fsp.readdir(path.join(dir, 'sounds'))).sort()).toEqual(['A', 'B', 'C'].map(name).sort());
  });
  it('Piper unreachable stops the run; retries back off 30 s, 1, 2, 4, 8 min, then every 10 min; a clean run resets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dir = await mkdir(); let calls = 0; let down = true;
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', fileName: name, log: quiet,
      loadTexts: async () => ['A', 'B'],
      synth: async () => { calls += 1; if (down) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); return WAV; } });
    await s.syncAll();
    expect(calls).toBe(1);
    const delays = [];
    for (let i = 0; i < 7; i += 1) {
      // delay as scheduled at the end of the run (vi.waitFor itself moves fake time a little)
      const st = s.getStatus(); delays.push(Date.parse(st.next_retry_at) - Date.parse(st.last_run_at));
      const d = Date.parse(st.next_retry_at) - Date.now();
      const before = calls;
      await vi.advanceTimersByTimeAsync(d);
      await vi.waitFor(() => { expect(calls).toBe(before + 1); expect(s.getStatus().next_retry_at).not.toBeNull(); });
    }
    expect(delays).toEqual([30000, 60000, 120000, 240000, 480000, 600000, 600000]);
    expect(s.getStatus()).toMatchObject({ pending: 2, ok: false });
    down = false;
    await vi.advanceTimersByTimeAsync(600000);
    await vi.waitFor(() => expect(s.getStatus()).toMatchObject({ ok: true, pending: 0, next_retry_at: null }));
    // back to the first step after a clean run
    down = true;
    await fsp.rm(path.join(dir, 'sounds', name('A')));
    await s.syncAll();
    expect(Date.parse(s.getStatus().next_retry_at) - Date.now()).toBe(30000);
    s.stop();
    expect(s.getStatus().next_retry_at).toBeNull();
  });
  it('a save during a waiting retry runs now and does not double up runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dir = await mkdir(); let active = 0; let maxActive = 0; let fail = true;
    const s = createTtsSync({ getDir: () => dir, getUrl: () => 'http://p', fileName: name, log: quiet,
      loadTexts: async () => ['A'],
      synth: async () => { active += 1; maxActive = Math.max(maxActive, active); await Promise.resolve(); active -= 1;
        if (fail) throw SLOW(); return WAV; } });
    await s.syncAll();
    expect(s.getStatus().next_retry_at).not.toBeNull();
    fail = false;
    await Promise.all([s.syncAll(), s.syncAll()]);
    expect(maxActive).toBe(1);
    expect(s.getStatus()).toMatchObject({ ok: true, pending: 0, next_retry_at: null });
  });
  it('knows when Piper is unreachable vs. slow', () => {
    expect(piperUnreachable(new Error('fetch failed'))).toBe(true);
    expect(piperUnreachable(Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }))).toBe(true);
    expect(piperUnreachable(new Error('PIPER_URL is not set'))).toBe(true);
    expect(piperUnreachable(SLOW())).toBe(false);
    expect(piperUnreachable(new Error('Piper answered HTTP 500'))).toBe(false);
  });
});

describe('position announcement', () => {
  const NOW = 1_800_000_000;
  const m = (uuid, joined, extra = {}) => ({ session_uuid: uuid, joined_epoch: String(joined), system_epoch: String(joined),
    base_score: '0', skill_score: '0', state: 'Waiting', ...extra });

  it('orders waiting callers like mod_callcenter (score = base score + time waited)', () => {
    const order = waitingOrder([m('c-3333333', NOW - 10), m('a-1111111', NOW - 100), m('t-0000000', NOW - 500, { state: 'Trying' }),
      m('b-2222222', NOW - 50, { base_score: '200' })], NOW);
    expect(order.map((x) => [x.uuid, x.position])).toEqual([['b-2222222', 1], ['a-1111111', 2], ['c-3333333', 3]]);
  });
  it('file: Piper text file, or the recording position_<n>.wav; none above the maximum', () => {
    const d = { ttsDir: '/fs/cc-hours/sounds', soundsDir: '/fs/sounds', fileName: (t) => `[${t}]` };
    expect(positionFile({ position_announce_text: 'You are number {n}.' }, 3, d)).toBe('/fs/cc-hours/sounds/[You are number 3.]');
    expect(positionFile({}, 3, d)).toBe('/fs/sounds/cc/position_3.wav');
    expect(positionFile({}, POSITION_MAX + 1, d)).toBeNull();
  });

  function setup({ members, files = null, interval = 60, text = null, connected = true }) {
    let t = NOW * 1000;
    const cmds = [];
    const esl = async (c) => {
      cmds.push(c);
      if (c === 'global_getvar cc_hours_dir') return '/fs/cc-hours';
      if (c === 'global_getvar storage_dir') return '/fs/storage';
      if (c === 'global_getvar sounds_dir') return '/fs/sounds';
      if (c.startsWith('file_exists ')) return files === null || files.includes(c.slice(12)) ? 'true' : 'false';
      return '+OK';
    };
    const a = createPositionAnnouncer({ esl, listMembers: async () => members, isConnected: () => connected, now: () => t, log: quiet,
      loadQueues: async () => [{ name: 'support@default', position_announce_interval: interval, position_announce_text: text, time_base_score: 'queue' }] });
    return { a, cmds, advance: (s) => { t += s * 1000; } };
  }

  it('announces each waiting caller their place once the interval has passed, then every interval', async () => {
    const members = [m('aaaa-1111', NOW - 70), m('bbbb-2222', NOW - 30)];
    const { a, cmds, advance } = setup({ members });
    expect((await a.tick()).map((p) => [p.uuid, p.position, p.file])).toEqual([['aaaa-1111', 1, '/fs/sounds/cc/position_1.wav']]);
    expect(cmds).toContain('uuid_displace aaaa-1111 start /fs/sounds/cc/position_1.wav 0');
    advance(5);
    expect(await a.tick()).toEqual([]);
    advance(30);
    expect((await a.tick()).map((p) => p.uuid)).toEqual(['bbbb-2222']);
    advance(30);
    expect((await a.tick()).map((p) => p.uuid)).toEqual(['aaaa-1111']);
  });
  it('typed text → the Piper file in FreeSWITCH\'s hours folder', async () => {
    const { a } = setup({ members: [m('aaaa-1111', NOW - 70)], text: 'You are caller number {n}.' });
    const [p] = await a.tick();
    expect(p.file).toBe(`/fs/cc-hours/sounds/${ttsFileName(positionText('You are caller number {n}.', 1))}`);
  });
  it('skips files FreeSWITCH does not have, and does nothing while ESL is down', async () => {
    const { a, cmds } = setup({ members: [m('aaaa-1111', NOW - 70)], files: [] });
    expect(await a.tick()).toEqual([]);
    expect(cmds.some((c) => c.startsWith('uuid_displace'))).toBe(false);
    const off = setup({ members: [m('aaaa-1111', NOW - 70)], connected: false });
    expect(await off.a.tick()).toEqual([]);
    expect(off.cmds).toEqual([]);
  });
});
