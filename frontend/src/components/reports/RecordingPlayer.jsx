import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Pause, Download, X } from 'lucide-react';
import { Recordings } from '../../api/client.js';
import { apiPathToUrl, clock } from '../../lib/recording.js';
import Switch from '../Switch.jsx';

// M5: inline player under a Call History row. Each open asks for a fresh play ticket
// (the <audio> element cannot send the login token). Download and legal hold are admin-only.

export const SPEEDS = [1, 1.5, 2];
// Download through a temporary <a download> link: the portal page stays where it is, also
// when the server answers with an error. Kept in an object so tests can replace it.
export const browser = {
  download(url) {
    const a = document.createElement('a');
    a.href = url; a.download = ''; a.rel = 'noopener'; a.style.display = 'none';
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); }
  },
};

/** Stop an <audio> completely: no sound, no more Range requests on the ticket URL. */
export function stopAudio(a) {
  if (!a) return;
  try { a.pause(); } catch { /* not playing */ }
  try { a.removeAttribute('src'); a.load(); } catch { /* jsdom / old browsers */ }
}
const GONE = 'This recording is no longer available.';

const errorText = (err, fallback) => (err?.response?.status === 404 ? GONE : (err?.response?.data?.error || fallback));

// QM1 (optional, additive): marks = timestamps (seconds) shown on the bar, click to jump;
// onTimeChange(sec) reports the position; seekTo = { t, n } jumps there (n makes a repeat jump new).
// showHold=false hides the Legal hold switch (pages that do not know the hold state; Download stays).
export default function RecordingPlayer({ callUuid, recording, isAdmin = false, onClose, onHoldChange, marks, onTimeChange, seekTo, showHold = true }) {
  const audio = useRef(null);
  // Callback ref: React calls it with null when the <audio> goes away (player closed,
  // row changed, error shown, page left) — the element is stopped fully then.
  const setAudio = useCallback((el) => {
    if (!el && audio.current) stopAudio(audio.current);
    audio.current = el;
  }, []);
  const [src, setSrc]         = useState(null);
  const [error, setError]     = useState(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime]       = useState(0);
  const [duration, setDuration] = useState(recording?.durationSec ?? null);
  const [speed, setSpeed]     = useState(1);
  const [busy, setBusy]       = useState(null);     // 'download' | 'hold'
  const [note, setNote]       = useState(null);

  // A fresh ticket every time the player opens.
  useEffect(() => {
    let live = true;
    Recordings.ticket(callUuid)
      .then((r) => {
        if (!live) return;
        if (!r?.url) { setError('The recording could not be opened. Try again.'); return; }
        setSrc(apiPathToUrl(r.url));
      })
      .catch((err) => { if (live) setError(errorText(err, 'The recording could not be opened. Try again.')); });
    return () => { live = false; };
  }, [callUuid]);

  // Start playing once the ticket URL is there (the click that opened the player allows it).
  useEffect(() => {
    const a = audio.current;
    if (!src || !a) return;
    try { const p = a.play?.(); if (p?.catch) p.catch(() => {}); } catch { /* the user presses Play */ }
  }, [src]);

  // defaultPlaybackRate too: a browser resets playbackRate to it when the file (re)loads.
  useEffect(() => {
    if (audio.current) { audio.current.defaultPlaybackRate = speed; audio.current.playbackRate = speed; }
  }, [speed, src]);

  function toggle() {
    const a = audio.current;
    if (!a || !src) return;
    if (a.paused) { const p = a.play?.(); if (p?.catch) p.catch(() => {}); } else a.pause();
  }

  function seek(v) {
    const a = audio.current;
    const t = Number(v);
    setTime(t);
    if (a) a.currentTime = t;
    onTimeChange?.(t);
  }

  async function download() {
    setBusy('download'); setNote(null);
    try {
      const r = await Recordings.ticket(callUuid, true);
      if (!r?.url) throw new Error('The download could not be started.');
      browser.download(apiPathToUrl(r.url));
    } catch (err) {
      setNote(errorText(err, 'The download could not be started.'));
    } finally { setBusy(null); }
  }

  async function setHold(on) {
    setBusy('hold'); setNote(null);
    try {
      await Recordings.setHold(callUuid, on);
      onHoldChange?.(on);
    } catch (err) {
      setNote(errorText(err, 'Legal hold could not be changed.'));
    } finally { setBusy(null); }
  }

  const max = Number.isFinite(duration) && duration > 0 ? duration : 0;

  useEffect(() => {
    if (seekTo && Number.isFinite(Number(seekTo.t))) seek(seekTo.t);
  }, [seekTo]); // eslint-disable-line react-hooks/exhaustive-deps

  const bar = (
    <input type="range" min={0} max={max || 0} step="0.1" value={Math.min(time, max || 0)} disabled={!src || !max}
      onChange={(e) => seek(e.target.value)} aria-label="Position in the recording"
      aria-valuetext={`${clock(time)} of ${clock(max)}`}
      className={`${marks?.length ? 'w-full' : 'flex-1 min-w-[8rem]'} accent-primary`} />
  );
  const shownMarks = (marks || []).filter((t) => Number.isFinite(Number(t)) && max && t >= 0 && t <= max);

  return (
    <div className="px-4 py-3 bg-surface-2 border-t border-border" role="region" aria-label="Recording player"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose?.(); } }}>
      {error ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-ink-dim" role="alert">{error}</p>
          <button type="button" className="btn-secondary px-2 py-1" onClick={onClose} aria-label="Close player"><X size={14} /></button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <button type="button" onClick={toggle} disabled={!src} aria-label={playing ? 'Pause' : 'Play'}
              className="h-8 w-8 shrink-0 rounded-full bg-primary text-white inline-flex items-center justify-center
                hover:bg-primary-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 disabled:opacity-60">
              {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} className="ml-0.5" aria-hidden="true" />}
            </button>
            <span className="text-xs tabular-nums text-ink w-10 text-right" aria-hidden="true">{clock(time)}</span>
            {marks?.length ? (
              <div className="relative flex-1 min-w-[8rem]">
                {bar}
                {shownMarks.map((t, i) => (
                  <button key={`${t}-${i}`} type="button" onClick={() => seek(t)} aria-label={`Jump to ${clock(t)}`} title={`Jump to ${clock(t)}`}
                    className="absolute -top-1 h-3 w-1.5 -ml-[3px] rounded-sm bg-warning hover:bg-warning/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
                    style={{ left: `calc(8px + (100% - 16px) * ${t / max})` }} />
                ))}
              </div>
            ) : bar}
            <span className="text-xs tabular-nums text-ink-dim w-10" aria-hidden="true">{max ? clock(max) : '—'}</span>
            <div className="inline-flex rounded-md border border-border-strong overflow-hidden" role="group" aria-label="Playback speed">
              {SPEEDS.map((s) => (
                <button key={s} type="button" aria-pressed={speed === s} onClick={() => setSpeed(s)}
                  className={`px-2 py-1 text-xs tabular-nums border-r border-border last:border-r-0
                    focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/50
                    ${speed === s ? 'bg-primary/10 text-primary font-semibold' : 'bg-surface text-ink-dim hover:bg-surface-2'}`}>
                  {s}×
                </button>
              ))}
            </div>
            {isAdmin && (
              <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={download} disabled={busy === 'download'}>
                <Download size={13} aria-hidden="true" /> {busy === 'download' ? 'Starting…' : 'Download'}
              </button>
            )}
            <button type="button" className="p-1.5 rounded-md text-ink-faint hover:text-ink hover:bg-surface"
              onClick={onClose} aria-label="Close player"><X size={14} aria-hidden="true" /></button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 mt-2">
            <p className="text-xs text-ink-dim">
              Your listening is recorded in the Activity Log.{!isAdmin && ' Download is for admins only.'}
            </p>
            {isAdmin && showHold && (
              <span className="inline-flex items-center gap-2" title="A recording on legal hold is never deleted by the nightly clean-up.">
                <Switch checked={Boolean(recording?.legalHold)} disabled={busy === 'hold'} label="Legal hold"
                  onChange={setHold} />
              </span>
            )}
          </div>
          {note && <p className="text-xs text-danger mt-1" role="alert">{note}</p>}
          {src && (
            <audio ref={setAudio} src={src} preload="metadata" className="hidden"
              onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
              onTimeUpdate={(e) => { const t = e.currentTarget.currentTime; setTime(t); onTimeChange?.(t); }}
              onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (Number.isFinite(d) && d > 0) setDuration(d); }}
              onError={() => { setPlaying(false); setError('The recording could not be played. It may no longer be available; close and open it again.'); }} />
          )}
        </>
      )}
    </div>
  );
}
