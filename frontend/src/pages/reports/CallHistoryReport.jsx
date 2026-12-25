import { useState, useEffect, useCallback, Fragment } from 'react';
import { Link } from 'react-router-dom';
import { PhoneCall, PhoneIncoming, PhoneOutgoing, PhoneMissed, ChevronLeft, ChevronRight, Search, Play, X, FileAudio } from 'lucide-react';
import { Reports, Agents } from '../../api/client.js';
import EmptyState from '../../components/EmptyState.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import RecordingPlayer from '../../components/reports/RecordingPlayer.jsx';
import { useAuth } from '../../hooks/useAuth.js';
import { can, PERMISSIONS } from '../../lib/can.js';
import { canPlay, noRecordingReason } from '../../lib/recording.js';
import { ScoreBadge, StatusTag } from '../../components/quality/Scoring.jsx';
import { reasonWord, scoreLabel } from '../../lib/quality.js';
import { fmtDurPadded, formatDateTime, useBusinessZone, zoneNote } from '../../lib/format.js';

const LIMIT = 25;

// Business time zone (tz from useBusinessZone; undefined = this computer's zone).
function fmtDT(iso, tz) { return iso ? formatDateTime(iso, tz, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'; }

// QM1: the Score cell. "Evaluate" only where the server says this user may score the call.
export function QualityCell({ c, playable }) {
  const q = c.quality;
  if (!q) return <span className="text-ink-faint">—</span>;
  const ev = q.evaluation;
  const callPath = `/quality/calls/${encodeURIComponent(c.call_uuid)}`;
  if (ev && ev.status !== 'draft') {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Link to={`/quality/evaluations/${ev.id}`} className="rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
          aria-label={`Score ${scoreLabel(ev.score, ev.criticalFail)}, open the evaluation`}>
          <ScoreBadge score={ev.score} criticalFail={ev.criticalFail} />
        </Link>
        {ev.status === 'disputed' ? <StatusTag status="disputed" />
          : ev.evaluatorName ? <span className="text-xs text-ink-faint">{ev.evaluatorName}</span> : null}
      </span>
    );
  }
  if (ev && ev.mine && q.canEvaluate) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <StatusTag status="draft" />
        <Link to={`${callPath}?evaluation=${ev.id}`} className="text-xs text-primary hover:underline">Continue</Link>
      </span>
    );
  }
  if (q.canEvaluate) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Link to={callPath} className={`${playable ? 'btn-primary' : 'btn-secondary'} px-2.5 py-1 text-xs`}>Evaluate</Link>
        {!playable && <span className="text-xs text-ink-faint">no recording</span>}
      </span>
    );
  }
  if (ev) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <StatusTag status="draft" />
        <span className="text-xs text-ink-faint">{reasonWord(q.reason)}</span>
      </span>
    );
  }
  return <span className="text-xs text-ink-faint">— {reasonWord(q.reason)}</span>;
}

function Dir({ c }) {
  if (c.missed || c.abandoned) return <span className="inline-flex items-center gap-1 text-lamp-alert"><PhoneMissed size={14} /><span className="text-xs">Missed</span></span>;
  return c.direction === 'outbound'
    ? <span className="inline-flex items-center gap-1 text-brand dark:text-brand-light"><PhoneOutgoing size={14} /><span className="text-xs">Out</span></span>
    : <span className="inline-flex items-center gap-1 text-lamp-available"><PhoneIncoming size={14} /><span className="text-xs">In</span></span>;
}

export default function CallHistoryReport() {
  const [rows, setRows]   = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage]   = useState(1);
  const [agent, setAgent] = useState('');
  const [dir, setDir]     = useState('');
  const [from, setFrom]   = useState('');
  const [to, setTo]       = useState('');
  const [search, setSearch]           = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [agents, setAgents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState(null);
  // M5: "Has recording" filter and the one open player ({ uuid, n } — n makes a re-open a fresh mount = fresh ticket).
  const [hasRec, setHasRec] = useState(false);
  // QM1: Score filter — '' (any) | 'scored' | 'unscored'.
  const [scored, setScored] = useState('');
  const [open, setOpen]     = useState(null);
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const zone = useBusinessZone();

  useEffect(() => { Agents.list().then(setAgents).catch(() => {}); }, []);

  const load = useCallback(async () => {
    setLoading(true); setError(null); setOpen(null);
    try {
      const res = await Reports.callHistory({
        page, limit: LIMIT, agent: agent || undefined, direction: dir || undefined,
        start_date: from || undefined, end_date: to || undefined, search: search || undefined,
        hasRecording: hasRec ? 1 : undefined,
        evaluation: scored || undefined,
      });
      setRows(res.data || []); setTotal(res.total || 0);
    } catch (e) {
      setError(e.response?.data?.error || e.message || 'Failed to load call history');
    } finally { setLoading(false); }
  }, [page, agent, dir, from, to, search, hasRec, scored]);

  useEffect(() => { load(); }, [load]);
  const totalPages = Math.max(1, Math.ceil(total / LIMIT));
  const reset = (setter) => (e) => { setPage(1); setter(e.target.value); };
  const togglePlayer = (uuid) => setOpen((o) => (o?.uuid === uuid ? null : { uuid, n: (o?.n || 0) + 1 }));
  const closePlayer = (uuid) => {
    setOpen(null);
    // Back to the row's play button, so keyboard users keep their place.
    setTimeout(() => [...document.querySelectorAll('[data-play]')].find((b) => b.dataset.play === uuid)?.focus(), 0);
  };
  const setHold = (uuid, legalHold) =>
    setRows((rs) => rs.map((r) => (r.call_uuid === uuid && r.recording ? { ...r, recording: { ...r.recording, legalHold } } : r)));
  const callerOf = (c) => (c.direction === 'outbound' ? c.dnis : (c.caller_name || c.ani || 'anonymous caller'));
  const COLS = 10;

  return (
    <div className="max-w-6xl">
      <h1 className="font-display font-bold text-lg text-ink flex items-center gap-2 mb-4">
        <PhoneCall size={20} className="text-brand dark:text-brand-light" /> Call History
      </h1>

      <div className="flex flex-wrap gap-2 mb-4">
        <select className="field-input w-auto" value={agent} onChange={reset(setAgent)} aria-label="Agent">
          <option value="">All agents</option>
          {agents.map(a => <option key={a.agent_id} value={a.agent_id}>{a.full_name} ({a.agent_id})</option>)}
        </select>
        <select className="field-input w-auto" value={dir} onChange={reset(setDir)} aria-label="Direction">
          <option value="">All directions</option>
          <option value="inbound">Inbound</option>
          <option value="outbound">Outbound</option>
        </select>
        <input type="date" className="field-input w-auto" value={from} onChange={reset(setFrom)} aria-label="From date" />
        <input type="date" className="field-input w-auto" value={to} onChange={reset(setTo)} aria-label="To date" />
        <form onSubmit={(e) => { e.preventDefault(); setPage(1); setSearch(searchInput.trim()); }} className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
          {/* F-1b D1: without view_caller_id the server searches the dialled number and call ID only. */}
          <input className="field-input w-48 pl-8"
            placeholder={can(user, PERMISSIONS.VIEW_CALLER_ID) ? 'Search number…' : 'Number or call ID…'}
            aria-label={can(user, PERMISSIONS.VIEW_CALLER_ID) ? 'Search caller or number' : 'Search dialled number or call ID'}
            value={searchInput} onChange={e => setSearchInput(e.target.value)} />
        </form>
        <select className="field-input w-auto" value={scored} onChange={reset(setScored)} aria-label="Score">
          <option value="">Score: any</option>
          <option value="scored">Scored</option>
          <option value="unscored">Not scored</option>
        </select>
        <button type="button" aria-pressed={hasRec}
          className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm transition-colors
            focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50
            ${hasRec ? 'border-primary/40 bg-primary/10 text-primary font-semibold' : 'border-border-strong bg-surface text-ink-dim hover:bg-surface-2'}`}
          onClick={() => { setPage(1); setHasRec((v) => !v); }}>
          <FileAudio size={14} aria-hidden="true" /> Has recording
        </button>
        <span className="self-center text-xs text-ink-faint" data-testid="zone-note">{zoneNote(zone)}</span>
      </div>

      <div className="card overflow-hidden">
        {loading ? (
          <div className="p-5"><LoadingState rows={5} cols={6} label="Loading call history…" /></div>
        ) : error ? (
          <div className="p-6 text-center">
            <p className="text-sm text-lamp-alert mb-2">{error}</p>
            <button className="btn-secondary" onClick={load}>Try again</button>
          </div>
        ) : rows.length === 0 ? (
          <EmptyState icon={PhoneCall} title="No calls"
            body={scored === 'scored' ? 'No scored calls match the selected filters.'
              : scored === 'unscored' ? 'No unscored calls match the selected filters.'
              : hasRec ? 'No calls with a recording match the selected filters.' : 'No calls match the selected filters.'} />
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr className="text-left text-[0.6875rem] text-ink-faint border-b border-border dark:border-panel-border">
                  <th className="th w-10 pr-0"><span className="sr-only">Recording</span></th>
                  <th className="th">Direction</th>
                  <th className="th">Agent</th>
                  <th className="th">Caller</th>
                  <th className="th">Queue</th>
                  <th className="th">Started</th>
                  <th className="th">Wait</th>
                  <th className="th">Talk</th>
                  <th className="th">Disposition</th>
                  <th className="th">Score</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(c => {
                  const playable = canPlay(c);
                  const isOpen = open?.uuid === c.call_uuid;
                  return (
                  <Fragment key={c.call_uuid}>
                  <tr className={`border-b border-border dark:border-panel-border/40 ${isOpen ? 'bg-surface-2' : ''}`}>
                    <td className="td w-10 pr-0">
                      {playable ? (
                        <button type="button" data-play={c.call_uuid} onClick={() => togglePlayer(c.call_uuid)}
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? 'Close recording' : 'Play recording'} of the call with ${callerOf(c)} at ${fmtDT(c.start_time, zone.tz)}`}
                          className="h-7 w-7 rounded-full border border-border-strong bg-surface text-primary inline-flex items-center justify-center
                            hover:bg-primary/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
                          {isOpen ? <X size={13} aria-hidden="true" /> : <Play size={13} className="ml-0.5" aria-hidden="true" />}
                        </button>
                      ) : (
                        <span className="text-ink-faint text-xs pl-2.5" title={noRecordingReason(c)}>
                          <span aria-hidden="true">—</span><span className="sr-only">{noRecordingReason(c)}</span>
                        </span>
                      )}
                    </td>
                    <td className="td"><Dir c={c} /></td>
                    <td className="td text-ink dark:text-ink-dim">{c.agent_id || '—'}</td>
                    <td className="td text-ink">{c.direction === 'outbound' ? c.dnis : (c.caller_name ? `${c.caller_name} (${c.ani || '—'})` : (c.ani || 'Anonymous'))}</td>
                    <td className="td text-ink-dim dark:text-ink-faint">{c.queue_name || '—'}</td>
                    <td className="td text-ink-dim dark:text-ink-faint">{fmtDT(c.start_time, zone.tz)}</td>
                    <td className="td text-ink-dim dark:text-ink-faint tabular-nums">{fmtDurPadded(c.wait_seconds)}</td>
                    <td className="td text-ink dark:text-ink-dim tabular-nums">{fmtDurPadded(c.talk_seconds)}</td>
                    <td className="td text-ink-dim dark:text-ink-faint">{c.disposition || '—'}</td>
                    <td className="td whitespace-nowrap"><QualityCell c={c} playable={playable} /></td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-border">
                      <td colSpan={COLS} className="p-0">
                        <RecordingPlayer key={open.n} callUuid={c.call_uuid} recording={c.recording} isAdmin={isAdmin}
                          onClose={() => closePlayer(c.call_uuid)} onHoldChange={(on) => setHold(c.call_uuid, on)} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
            <p className="px-4 py-2 text-xs text-ink-dim border-t border-border">
              “—” in the first column = no recording: the queue does not record, nobody answered, or the recording is past the keep period.
              Score “—” = the call cannot be scored; the reason is next to it. Score: 85 % and above green, 70–84 % plain, below 70 % amber, critical fail red. Only answered queue calls with an agent can be scored, never your own.
            </p>
          </div>
        )}
      </div>

      {!loading && !error && total > 0 && (
        <div className="flex items-center justify-between mt-3 text-xs text-ink-dim dark:text-ink-faint">
          <span>{total} call{total === 1 ? '' : 's'}</span>
          <div className="flex items-center gap-2">
            <button className="btn-secondary p-1.5" disabled={page <= 1} onClick={() => setPage(p => p - 1)} aria-label="Previous"><ChevronLeft size={14} /></button>
            <span>Page {page} / {totalPages}</span>
            <button className="btn-secondary p-1.5" disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} aria-label="Next"><ChevronRight size={14} /></button>
          </div>
        </div>
      )}
    </div>
  );
}
