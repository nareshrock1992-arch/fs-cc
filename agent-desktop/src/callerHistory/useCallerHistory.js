import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { digits } from '../interactions/correlate.js';

export const MIN_DIGITS = 3;
const EMPTY = { key: null, data: null, loading: false, error: false };

/**
 * One GET /agent-desk/caller-history per interaction (M8 part 2). Lifted out of
 * CallerHistoryCard so the Customer panel's repeat-caller badge (M8 S1) reads the same
 * answer — no second request. Pass null to skip (e.g. the card was given the data).
 * A new interaction from the same number refetches, so the call that just ended shows up.
 */
export function useCallerHistory(interaction) {
  const number = interaction?.number;
  const key = digits(number);
  const usable = key.length >= MIN_DIGITS;
  const fetchKey = interaction && usable ? `${key}|${interaction?.id ?? ''}` : null;
  const [state, setState] = useState(EMPTY);

  useEffect(() => {
    if (!fetchKey) { setState(EMPTY); return undefined; }
    let live = true;
    setState({ key: fetchKey, data: null, loading: true, error: false });
    api.callerHistory(number)
      .then((r) => live && setState({ key: fetchKey, data: r || { calls_30d: 0, calls: [] }, loading: false, error: false }))
      .catch(() => live && setState({ key: fetchKey, data: null, loading: false, error: true }));
    return () => { live = false; };
  }, [fetchKey]); // eslint-disable-line react-hooks/exhaustive-deps -- number is part of fetchKey

  // Never hand out the previous caller's answer for a new call.
  if (state.key !== fetchKey) return { ...EMPTY, key: fetchKey, usable, loading: Boolean(fetchKey) };
  return { ...state, usable };
}
