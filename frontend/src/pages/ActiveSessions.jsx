import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MonitorSmartphone, RefreshCw } from 'lucide-react';
import { Sessions } from '../api/client.js';
import PageHeader from '../components/PageHeader.jsx';
import Modal from '../components/Modal.jsx';
import EmptyState from '../components/EmptyState.jsx';
import LoadingState from '../components/LoadingState.jsx';
import { buttonSecondary, buttonDanger, inputClass } from '../components/form.jsx';
import { useAuth } from '../hooks/useAuth.js';

// FS-CC 0d PR 2b — Security → Active sessions (brief §2.9). The server decides what each caller
// sees and may end (§2.8): admin = everyone, supervisor with "change agent state" = agent desks +
// own, other supervisors = own only. This page only shows what the server returns.

const ROLE = { admin: 'Admin', supervisor: 'Supervisor', agent: 'Agent' };
const APP = { portal: 'Portal', desk: 'Agent desk' };
const END_TEXT = { logout: 'Signed out', ended: 'Ended', expired: 'Time limit reached', idle: 'Idle too long', revoked: 'Access changed', renewed: 'Signed in again' };
// Why the server ended it (end_reason codes) in the admin's words; unknown codes are not shown raw.
const REASON_TEXT = { password_reset: 'password changed', pin_reset: 'PIN changed', deactivated: 'agent switched off', other_device: 'from another device', renewed: '' };

export function ago(iso, now = Date.now()) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleString();
}
export const deviceText = (d) => [d?.browser, d?.os].filter(Boolean).join(' on ') || 'Unknown device';
export function personLine(p) {
  if (p.kind === 'agent') return p.name && p.name !== p.id ? `Agent · ${p.id}` : 'Agent';
  return ROLE[p.role] || 'Staff';
}
export function endedText(s) {
  const what = END_TEXT[s.endKind] || 'Ended';
  const by = s.endKind === 'ended' && s.endedBy ? ` by ${s.endedBy}` : '';
  const code = s.endReason;
  const known = code != null && Object.prototype.hasOwnProperty.call(REASON_TEXT, code);
  // A reason typed by the person who ended it is shown as typed; a server code in words.
  const why = !code ? '' : known ? (REASON_TEXT[code] ? ` (${REASON_TEXT[code]})` : '') : (s.endKind === 'ended' ? ` — ${code}` : '');
  return `${what}${by}${why}`;
}

const Badge = ({ tone, children }) => (
  <span className={`ml-1.5 inline-block rounded px-1.5 py-px text-[11px] font-medium align-middle ${tone === 'warn' ? 'bg-warning/15 text-warning' : 'bg-primary/10 text-primary'}`}>{children}</span>
);

export default function ActiveSessions({ api = Sessions }) {
  const { user } = useAuth() || {};
  const isAdmin = user?.role === 'admin';
  const seq = useRef(0);   // only the latest list reply is shown (tab / search can change mid-request)
  const [tab, setTab] = useState('open');
  const [kind, setKind] = useState('');
  const [person, setPerson] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState(null);       // the row the End dialog is for
  const [reason, setReason] = useState('');
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeBad, setNoticeBad] = useState(false);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const data = await api.list({ status: tab, kind: kind || undefined, person: person.trim() || undefined });
      if (my !== seq.current) return;
      setRows(data.sessions || []); setError('');
    } catch (e) {
      if (my !== seq.current) return;
      setError(e?.response?.data?.error || 'Could not load the sessions. Try again.');
    }
  }, [api, tab, kind, person]);

  useEffect(() => {
    seq.current += 1;   // a reply for the previous tab / search is ignored, also during the typing pause
    setRows(null);
    if (!person) { load(); return undefined; }
    const t = setTimeout(load, 300);   // wait for typing to pause
    return () => clearTimeout(t);
  }, [load, person]);

  const perPerson = useMemo(() => {
    const n = new Map();
    for (const s of rows || []) if (!s.endedAt && !s.current) n.set(`${s.person.kind}:${s.person.id}`, (n.get(`${s.person.kind}:${s.person.id}`) || 0) + 1);
    return n;
  }, [rows]);
  const countFor = (s) => perPerson.get(`${s.person.kind}:${s.person.id}`) || 1;
  // End all: agents (in the caller's scope) or, for admins, staff. A supervisor's own other devices
  // are ended one by one here (the staff "end all" route is admin only).
  const canEndAll = (s) => s && countFor(s) > 1 && (s.person.kind === 'agent' || isAdmin);
  const isSelf = (s) => s?.person.kind === 'staff' && user?.id != null && String(s.person.id) === String(user.id);

  const openEnd = (s) => { setTarget(s); setReason(''); setAll(false); setNotice(''); };
  const confirmEnd = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const r = all
        ? await api.endPerson(target.person.kind, target.person.id, reason.trim() || undefined)
        : await api.end(target.sid, reason.trim() || undefined);
      const n = r?.ended ?? 1;
      setNotice(`${target.person.name}: ${n} session${n === 1 ? '' : 's'} ended.`); setNoticeBad(false);
      setTarget(null);
      await load();
    } catch (e) {
      setNotice(e?.response?.data?.error || 'Could not end the session. Try again.'); setNoticeBad(true);
      setTarget(null);
      await load();
    } finally { setBusy(false); }
  };

  const tabBtn = (id, label) => (
    <button type="button" aria-pressed={tab === id} onClick={() => setTab(id)}
      className={`px-1 pb-2 -mb-px text-sm border-b-2 ${tab === id ? 'border-primary text-ink font-semibold' : 'border-transparent text-ink-dim hover:text-ink'}`}>
      {label}{tab === id && rows ? <span className="ml-1 text-ink-faint font-normal">{rows.length}</span> : null}
    </button>
  );

  const name = target?.person?.name;
  const isDesk = target?.app === 'desk';
  return (
    <div>
      <PageHeader title="Active sessions" icon={MonitorSmartphone}
        description="Who is signed in to the portal and the agent desk, on which device"
        actions={<button type="button" className={buttonSecondary} onClick={load}><RefreshCw size={14} aria-hidden="true" /> Refresh</button>} />

      <div role="group" aria-label="Show sessions" className="flex gap-5 border-b border-border mb-3">
        {tabBtn('open', 'Signed in now')}
        {tabBtn('ended', 'Recently ended')}
      </div>

      <div className="flex flex-wrap gap-2 mb-3">
        <label className="sr-only" htmlFor="sess-person">Search person or agent</label>
        <input id="sess-person" className={`${inputClass} w-56`} placeholder="Search person or agent" value={person} onChange={(e) => setPerson(e.target.value)} />
        <label className="sr-only" htmlFor="sess-kind">Show</label>
        <select id="sess-kind" className={`${inputClass} w-40`} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Everyone</option><option value="staff">Staff</option><option value="agent">Agents</option>
        </select>
      </div>

      <p aria-live="polite" className={`text-sm min-h-[1.25rem] mb-1 ${noticeBad ? 'text-danger' : 'text-ink-dim'}`}>{notice}</p>
      {error && <p role="alert" className="text-sm text-danger mb-2">{error}</p>}

      {!rows && !error && <LoadingState rows={4} cols={5} />}
      {rows && rows.length === 0 && (
        <EmptyState icon={MonitorSmartphone} compact title={person || kind ? 'No matching sessions' : tab === 'open' ? 'Nobody else is signed in' : 'No sessions ended in the last 7 days'} />
      )}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="data-table">
            <thead><tr>
              <th>Person</th><th>App</th><th>Device</th>
              <th>{tab === 'open' ? 'Last activity' : 'Ended'}</th>
              <th>{tab === 'open' ? 'Signed in' : 'How it ended'}</th>
              <th><span className="sr-only">Action</span></th>
            </tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.sid}>
                  <td>
                    <div className="font-medium text-ink">{s.person.name}
                      {s.current && <Badge>This session</Badge>}
                      {s.onCall && <Badge tone="warn">On a call</Badge>}
                    </div>
                    <div className="text-xs text-ink-dim">{personLine(s.person)}</div>
                  </td>
                  <td>{APP[s.app] || s.app}</td>
                  <td>{deviceText(s.device)}<div className="text-xs text-ink-dim tabular-nums">{s.ip || ''}</div></td>
                  <td className="tabular-nums">{ago(tab === 'open' ? s.lastActiveAt : s.endedAt)}</td>
                  <td className={tab === 'open' ? 'tabular-nums' : ''}>{tab === 'open' ? ago(s.signedInAt) : endedText(s)}</td>
                  <td className="text-right">
                    {tab === 'open' && (s.current
                      ? <span className="text-xs text-ink-dim">Use Sign out</span>
                      : <button type="button" className={`${buttonSecondary} h-8 px-3 text-xs`} onClick={() => openEnd(s)}
                          aria-label={`End ${s.person.name}'s ${APP[s.app] || ''} session`}>End session</button>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={Boolean(target)} onClose={() => !busy && setTarget(null)}
        title={target ? `End ${name}'s ${isDesk ? 'desk' : 'portal'} session?` : ''}
        footer={<>
          <button type="button" className={buttonSecondary} disabled={busy} onClick={() => setTarget(null)}>Cancel</button>
          <button type="button" className={buttonDanger} disabled={busy} onClick={confirmEnd}>{all ? 'End all sessions' : 'End session'}</button>
        </>}>
        {target && (
          <div className="space-y-3 text-sm">
            <p className="text-ink-dim">
              {`${name} is signed out ${all ? 'on all devices' : 'on this device'} at once.`}
              {isDesk && ` ${name} is set to Logged Out now if no other desk stays open, so no new calls are offered.`}
            </p>
            {target.onCall && (
              <p className="text-warning">
                {name} is on a call. A connected call continues until it ends, but its notes and outcome cannot be
                saved on the desk afterwards. A ringing call is declined and goes back to the queue.
              </p>
            )}
            <div>
              <label htmlFor="sess-reason" className="block text-ink-dim mb-1">Reason (optional)</label>
              <input id="sess-reason" className={`${inputClass} w-full`} maxLength={200} placeholder="For example: lost laptop"
                value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            {canEndAll(target) && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
                {isSelf(target) ? `End all my other sessions (${countFor(target)})` : `End all of ${name}'s sessions (${countFor(target)})`}
              </label>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
