import { X } from 'lucide-react';

// M5: "Queues this supervisor manages" in the Edit user window (supervisors only).
// value = array of queue ids (null while loading), queues = all queues from the API.

export function sameIds(a = [], b = []) {
  const x = [...a].map(String).sort(), y = [...b].map(String).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export default function SupervisorQueuesField({ value, queues = [], loadError = false, onChange }) {
  const label = (id) => {
    const q = queues.find((x) => String(x.id) === String(id));
    return q ? (q.display_name || q.name) : `Queue ${id}`;
  };
  const chosen = Array.isArray(value) ? value : [];
  const left = queues.filter((q) => !chosen.some((id) => String(id) === String(q.id)));

  return (
    <div role="group" aria-labelledby="sup-queues-label" className="mb-4">
      <p id="sup-queues-label" className="text-[0.8125rem] font-medium text-ink mb-1.5">Queues this supervisor manages</p>
      {loadError ? (
        <p className="text-xs text-ink-dim">The queues could not be loaded; they are left unchanged.</p>
      ) : value === null ? (
        <p className="text-xs text-ink-dim" role="status">Loading queues…</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            {chosen.map((id) => (
              <span key={id} className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full text-xs bg-primary/10 text-primary">
                {label(id)}
                <button type="button" aria-label={`Remove ${label(id)}`} onClick={() => onChange(chosen.filter((x) => x !== id))}
                  className="rounded-full p-0.5 hover:bg-primary/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))}
            {left.length > 0 && (
              <select aria-label="Add queue" value="" className="input-sm w-auto"
                onChange={(e) => {
                  const q = left.find((x) => String(x.id) === e.target.value);
                  if (q) onChange([...chosen, q.id]);
                }}>
                <option value="">+ Add queue</option>
                {left.map((q) => <option key={q.id} value={String(q.id)}>{q.display_name || q.name}</option>)}
              </select>
            )}
            {queues.length === 0 && <span className="text-xs text-ink-dim">No queues exist yet.</span>}
          </div>
          <p className="text-xs text-ink-dim mt-1 leading-snug">
            They can listen to recordings of these queues only. With no queue chosen they hear none. Admins hear all.
          </p>
        </>
      )}
    </div>
  );
}
