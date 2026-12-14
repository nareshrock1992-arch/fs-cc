// LO-3 — queue sorting and "closed" health (pure functions, hand-computed orders).
import { describe, expect, it } from 'vitest';
import { sortQueues, withClosedHealth } from '../model.js';

const q = (name, o) => ({ name, display: name.toUpperCase(), waiting: 0, longest: null, sl: null, offered: 0, abandoned: 0, available: 0, health: 'ok', ...o });
const rows = [
  q('a', { waiting: 2, longest: 40, sl: 90, offered: 10, abandoned: 1, available: 0, health: 'critical' }),
  q('b', { waiting: 5, longest: 20, sl: 50, offered: 10, abandoned: 5, available: 3, health: 'warning' }),
  q('c', { sl: null, offered: 0, available: 1, health: 'idle' }),
  q('d', { waiting: 1, longest: 60, sl: 70, offered: 4, abandoned: 0, available: 2, health: 'warning' }),
];
const order = (sort) => sortQueues(rows, sort).map((r) => r.name);

describe('sortQueues', () => {
  it('attention: health rank, then longest wait', () => expect(order('attention')).toEqual(['a', 'd', 'b', 'c']));
  it('highest waiting', () => expect(order('waiting')).toEqual(['b', 'a', 'd', 'c']));
  it('longest wait, none last', () => expect(order('longest')).toEqual(['d', 'a', 'b', 'c']));
  it('lowest service level, no calls last', () => expect(order('sl')).toEqual(['b', 'd', 'a', 'c']));
  it('highest abandonment rate, no calls last', () => expect(order('abandon')).toEqual(['b', 'a', 'd', 'c']));
  it('most available agents', () => expect(order('available')).toEqual(['b', 'd', 'c', 'a']));
  it('name', () => expect(order('name')).toEqual(['a', 'b', 'c', 'd']));
  it('does not change the input', () => { sortQueues(rows, 'name'); expect(rows.map((r) => r.name)).toEqual(['a', 'b', 'c', 'd']); });
});

describe('withClosedHealth', () => {
  const hours = {
    c: { open: false, reason: 'closed' },
    a: { open: false, reason: 'closed' },          // closed but a caller is waiting → stays critical
    d: { open: true, reason: 'holiday' },           // holiday counts as closed; d has a caller waiting → stays
    b: { open: false, reason: 'special_hours' },    // special hours = open
  };
  it('closed only when closed by hours and nobody waits', () => {
    expect(withClosedHealth(rows, hours).map((r) => r.health)).toEqual(['critical', 'warning', 'closed', 'warning']);
    expect(withClosedHealth([q('e', { health: 'ok' })], { e: { open: true, reason: 'holiday' } })[0].health).toBe('closed');
  });
});
