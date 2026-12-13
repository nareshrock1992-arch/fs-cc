import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardCheck, Loader2, AlertTriangle } from 'lucide-react';
import { api } from '../api/client.js';
import { Badge, Button, EmptyState } from '../ui/primitives.jsx';
import {
  REASON_MAX, statusInfo, scoreInfo, formatPct, answerLabel, answerLostMarks, formatOffset,
  disputeTime, shortWhen, disputeReasonError, disputeOutcomeLabel, mergeRow,
} from './quality.js';

/**
 * QualityPage (QM1) — "My evaluations" on the Agent Desktop (mockup screen 7).
 *
 * The agent sees their own scored calls: score, comments per question and the overall
 * comment. They acknowledge an evaluation or dispute it once, with a required reason.
 * Score and comments only — the desk has no recording access and renders no player
 * (owner decision 1). Loaded lazily; it fetches only on open and on the agent's own
 * actions, so it never polls during a call.
 *
 * Wide screens: list left, detail right. Narrow screens: list above detail.
 */

const PAGE_SIZE = 20;
const H2 = 'flex items-center gap-2 text-[0.8125rem] font-semibold text-ink';

export default function QualityPage({ onNewCount }) {
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState(null);          // { total, page, newCount, average30d }
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(null);
  const [moreLoading, setMoreLoading] = useState(false);
  const detailHeading = useRef(null);
  const focusDetail = useRef(false);
  const reportCount = useRef(onNewCount);
  reportCount.current = onNewCount;

  const loadPage = useCallback(async (page) => {
    const r = await api.myEvaluations({ page, limit: PAGE_SIZE });
    const data = Array.isArray(r?.data) ? r.data : [];
    setMeta({ total: Number(r?.total) || 0, page: Number(r?.page) || page, newCount: Number(r?.newCount) || 0, average30d: r?.average30d || null });
    if (Number.isFinite(Number(r?.newCount))) reportCount.current?.(Number(r.newCount));
    return data;
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const data = await loadPage(1);
        if (!live) return;
        setRows(data);
        // Open the newest unread evaluation, else the most recent one.
        const first = data.find((d) => d.isNew) || data[0];
        if (first) setSelectedId(first.id);
      } catch (err) {
        if (live) setListError(err?.message || 'Could not load your evaluations.');
      } finally { if (live) setLoading(false); }
    })();
    return () => { live = false; };
  }, [loadPage]);

  useEffect(() => {
    if (selectedId === null) return undefined;
    let live = true;
    setDetailLoading(true); setDetailError(null);
    api.myEvaluation(selectedId)
      .then((d) => { if (live) setDetail(d); })
      .catch((err) => { if (live) { setDetail(null); setDetailError(err?.message || 'Could not open this evaluation.'); } })
      .finally(() => {
        if (!live) return;
        setDetailLoading(false);
        if (focusDetail.current) {
          focusDetail.current = false;
          const h = detailHeading.current;
          if (h) { h.focus?.(); h.scrollIntoView?.({ block: 'nearest' }); }
        }
      });
    return () => { live = false; };
  }, [selectedId]);

  async function loadMore() {
    setMoreLoading(true);
    try {
      const data = await loadPage((meta?.page || 1) + 1);
      setRows((prev) => [...prev, ...data.filter((d) => !prev.some((p) => p.id === d.id))]);
    } catch (err) {
      setListError(err?.message || 'Could not load more evaluations.');
    } finally { setMoreLoading(false); }
  }

  function select(id) {
    focusDetail.current = true;
    setSelectedId(id);
  }

  function onChanged(ev, wasNew) {
    setDetail(ev);
    setRows((prev) => mergeRow(prev, ev));
    if (wasNew && ev.status !== 'submitted') {
      setMeta((m) => {
        const n = Math.max(0, (m?.newCount || 0) - 1);
        reportCount.current?.(n);
        return { ...m, newCount: n };
      });
    }
  }

  const avg = meta?.average30d;
  const avgText = avg && avg.score !== null && avg.score !== undefined && avg.count > 0
    ? `average ${formatPct(avg.score)} % · last 30 days`
    : 'no scores in the last 30 days';
  const hasMore = meta && rows.length < meta.total;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 items-start lg:grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)]">
      <section aria-labelledby="qm-list-title" className="rounded-lg border border-panel-border bg-panel-surface min-w-0">
        <header className="flex items-center justify-between gap-2 px-4 h-11 border-b border-panel-border">
          <h2 id="qm-list-title" className={H2}><ClipboardCheck size={15} className="text-ink-dim" aria-hidden="true" />My evaluations</h2>
          {meta && <span className="text-[0.6875rem] text-ink-dim truncate">{avgText}</span>}
        </header>

        {loading && (
          <p className="flex items-center gap-2 p-4 text-sm text-ink-dim" role="status">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />Loading your evaluations…
          </p>
        )}
        {!loading && listError && rows.length === 0 && (
          <p role="alert" className="m-4 rounded-md border border-status-error/40 bg-status-error/10 p-3 text-sm text-status-error">
            {listError}
          </p>
        )}
        {!loading && !listError && rows.length === 0 && (
          <EmptyState icon={ClipboardCheck} title="No evaluations yet">
            When a supervisor scores one of your calls, the score and comments appear here.
          </EmptyState>
        )}

        {rows.length > 0 && (
          <ul className="divide-y divide-panel-border" aria-label="Evaluations">
            {rows.map((r) => {
              const s = statusInfo(r.status);
              const sc = scoreInfo(r.score, r.criticalFail);
              const active = r.id === selectedId;
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => select(r.id)}
                    aria-current={active ? 'true' : undefined}
                    data-evaluation-row={r.id}
                    className={`w-full text-left px-4 py-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 transition-colors
                      focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus
                      ${active ? 'bg-primary/10' : 'hover:bg-panel-raised'}`}
                  >
                    <span className="text-sm font-semibold text-ink tabular-nums">{shortWhen(r.callStartedAt)}</span>
                    <span className="text-sm text-ink truncate min-w-0">· {r.queue || '—'}</span>
                    <span className="flex-1" />
                    <Badge tone={sc.tone} className="tabular-nums">{sc.label}</Badge>
                    <span className="basis-full flex items-center gap-2 text-xs text-ink-dim">
                      <span className="truncate">{[r.evaluatorName, r.formName].filter(Boolean).join(' · ')}</span>
                      <span className="flex-1" />
                      <Badge tone={s.tone}>{s.label}</Badge>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {listError && rows.length > 0 && <p role="alert" className="px-4 py-2 text-xs text-status-error">{listError}</p>}
        {hasMore && (
          <div className="p-3 border-t border-panel-border">
            <Button size="sm" variant="ghost" className="w-full" onClick={loadMore} disabled={moreLoading}>
              {moreLoading ? 'Loading…' : `Show more (${meta.total - rows.length} older)`}
            </Button>
          </div>
        )}
      </section>

      {(rows.length > 0 || selectedId !== null) && (
      <section aria-label="Evaluation detail" className="rounded-lg border border-panel-border bg-panel-surface min-w-0">
        {selectedId === null && !loading && rows.length > 0 && (
          <EmptyState title="Choose an evaluation">Pick a scored call on the list to see the score and comments.</EmptyState>
        )}
        {selectedId !== null && detailLoading && !detail && (
          <p className="flex items-center gap-2 p-4 text-sm text-ink-dim" role="status">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />Opening…
          </p>
        )}
        {detailError && (
          <p role="alert" className="m-4 rounded-md border border-status-error/40 bg-status-error/10 p-3 text-sm text-status-error">{detailError}</p>
        )}
        {detail && !detailError && (
          <EvaluationDetail key={detail.id} ev={detail} headingRef={detailHeading} onChanged={onChanged} />
        )}
      </section>
      )}
    </div>
  );
}

function EvaluationDetail({ ev, headingRef, onChanged }) {
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState(null);
  const [busy, setBusy] = useState(null);           // 'ack' | 'dispute'
  const [error, setError] = useState(null);
  const reasonRef = useRef(null);
  const sc = scoreInfo(ev.score, ev.criticalFail);
  const st = statusInfo(ev.status);
  const caller = ev.ani || null;   // already masked by the server; shown as given
  const title = [shortWhen(ev.callStartedAt), ev.queue, caller && `caller ${caller}`].filter(Boolean).join(' · ');
  const canAct = ev.canAcknowledge || ev.canDispute;

  async function acknowledge() {
    setBusy('ack'); setError(null);
    try { onChanged(await api.acknowledgeEvaluation(ev.id), ev.status === 'submitted'); }
    catch (err) { setError(err?.message || 'Could not acknowledge. Try again.'); }
    finally { setBusy(null); }
  }

  async function dispute() {
    const problem = disputeReasonError(reason);
    if (problem) { setReasonError(problem); reasonRef.current?.focus(); return; }
    setBusy('dispute'); setError(null); setReasonError(null);
    try { onChanged(await api.disputeEvaluation(ev.id, reason.trim()), ev.status === 'submitted'); }
    catch (err) {
      if (err?.code === 'INVALID') setReasonError(err.message || 'Check the reason.');
      else setError(err?.message || 'Could not send the dispute. Try again.');
    } finally { setBusy(null); }
  }

  return (
    <div>
      <header className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-panel-border">
        <h2 ref={headingRef} tabIndex={-1} className={`${H2} focus:outline-none`}>{title}</h2>
        <span className="flex items-center gap-1.5">
          <Badge tone={st.tone}>{st.label}</Badge>
          <Badge tone={sc.tone} className="tabular-nums">{sc.label}</Badge>
        </span>
      </header>

      <div className="p-4 space-y-3">
        <p className="text-xs text-ink-dim">
          Scored by {ev.evaluatorName || 'a supervisor'}{ev.submittedAt ? ` on ${shortWhen(ev.submittedAt)}` : ''}
          {ev.formName ? ` · ${ev.formName}${ev.version ? ` v${ev.version}` : ''}` : ''}
        </p>

        {ev.criticalFail && (
          <p className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error/10 p-2.5 text-sm text-status-error">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              Critical fail: a must-pass question was answered No, so the score is 0.
              {ev.wouldHaveBeen !== null && ev.wouldHaveBeen !== undefined && ` Without it the score would have been ${formatPct(ev.wouldHaveBeen)} %.`}
            </span>
          </p>
        )}

        {ev.overallComment && (
          <blockquote className="border-l-2 border-primary/60 pl-3 text-sm text-ink whitespace-pre-wrap break-words">
            {ev.overallComment}
          </blockquote>
        )}

        <div className="space-y-3">
          {(ev.sections || []).map((s) => (
            <div key={s.id}>
              <h3 className="flex items-center justify-between gap-2 text-xs font-semibold text-ink-dim uppercase tracking-wide">
                <span>{s.title}</span>
                <span className="normal-case font-normal tabular-nums">
                  {s.score === null || s.score === undefined ? 'all N/A' : `${formatPct(s.score)} %`} · weight {formatPct(s.weight)} %
                </span>
              </h3>
              <ul className="mt-1 divide-y divide-panel-border">
                {(s.questions || []).map((q) => {
                  const lost = answerLostMarks(q);
                  const at = formatOffset(q.timestampSec);
                  return (
                    <li key={q.questionId} className="flex items-start justify-between gap-3 py-1.5 text-sm">
                      <span className="min-w-0">
                        <span className="text-ink">{q.text}</span>
                        {q.critical && <Badge tone="neutral" className="ml-1.5 align-middle">Must pass</Badge>}
                        {(q.comment || at) && (
                          <span className="block text-xs text-ink-dim break-words">
                            {at && <span className="mr-1.5 tabular-nums" title="Time in the call this comment is about">at {at}</span>}
                            {q.comment}
                          </span>
                        )}
                      </span>
                      <b className={`shrink-0 tabular-nums ${lost ? 'text-status-error' : 'text-ink'}`}>{answerLabel(q)}</b>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>

        <DisputeSummary ev={ev} />

        {ev.status === 'acknowledged' && ev.acknowledgedAt && (
          <p className="text-xs text-ink-dim">You acknowledged this on {shortWhen(ev.acknowledgedAt)}.</p>
        )}

        {canAct && (
          <div className="space-y-2 pt-1">
            {ev.canDispute && (
              <div>
                <label htmlFor={`qm-reason-${ev.id}`} className="block text-sm font-semibold text-ink">Disagree with this score?</label>
                <textarea
                  id={`qm-reason-${ev.id}`}
                  ref={reasonRef}
                  rows={3}
                  maxLength={REASON_MAX}
                  value={reason}
                  onChange={(e) => { setReason(e.target.value); if (reasonError) setReasonError(null); }}
                  placeholder="Tell your supervisor why (required to dispute)"
                  aria-invalid={reasonError ? 'true' : undefined}
                  aria-describedby={`qm-reason-hint-${ev.id}${reasonError ? ` qm-reason-err-${ev.id}` : ''}`}
                  className="mt-1 w-full rounded-md border border-panel-border bg-panel-surface px-2.5 py-1.5 text-sm text-ink
                             placeholder:text-ink-faint focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                />
                {reasonError && <p id={`qm-reason-err-${ev.id}`} role="alert" className="text-xs text-status-error">{reasonError}</p>}
                <p id={`qm-reason-hint-${ev.id}`} className="text-xs text-ink-faint">
                  You can dispute once. A supervisor or admin replies here. Listening to the call is not available on the desk yet.
                </p>
              </div>
            )}
            {error && <p role="alert" className="text-xs text-status-error">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              {ev.canDispute && (
                <Button onClick={dispute} disabled={busy !== null}>{busy === 'dispute' ? 'Sending…' : 'Dispute'}</Button>
              )}
              {ev.canAcknowledge && (
                <Button variant="primary" onClick={acknowledge} disabled={busy !== null}>
                  {busy === 'ack' ? 'Saving…' : 'Acknowledge'}
                </Button>
              )}
            </div>
            {ev.canAcknowledge && (
              <p className="text-xs text-ink-faint text-right">Acknowledge means you have read it. You cannot dispute it afterwards.</p>
            )}
          </div>
        )}
        {!canAct && (
          <p className="text-xs text-ink-faint">Listening to the call is not available on the desk yet.</p>
        )}
      </div>
    </div>
  );
}

function DisputeSummary({ ev }) {
  const d = ev.dispute;
  if (!d) return null;
  const outcome = disputeOutcomeLabel(d);
  const when = disputeTime(ev);
  return (
    <div className="rounded-md border border-panel-border bg-panel-raised p-3 space-y-2 text-sm">
      <div>
        <p className="text-xs font-semibold text-ink-dim">Your dispute{when ? ` · ${shortWhen(when)}` : ''}</p>
        <p className="text-ink whitespace-pre-wrap break-words">{d.reason}</p>
      </div>
      {d.reply ? (
        <div>
          <p className="text-xs font-semibold text-ink-dim">Reply{d.repliedAt ? ` · ${shortWhen(d.repliedAt)}` : ''} · {outcome}</p>
          <p className="text-ink whitespace-pre-wrap break-words">{d.reply}</p>
        </div>
      ) : (
        <p className="text-xs text-ink-dim">Waiting for a supervisor's reply. You will see it here.</p>
      )}
    </div>
  );
}
