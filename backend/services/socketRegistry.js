// ─────────────────────────────────────────────────────────────────────────────
// F-1a D3 — ending a person's live (Socket.IO) access at once.
// Kept apart from socketService.js on purpose: controllers import revokeSockets from
// here without pulling in Socket.IO setup or the FreeSWITCH connection.
// socketService.initSocket() registers the server instance.
// SINGLE BACKEND PROCESS (0d PR 1): only the sockets of THIS process are reached (no adapter /
// shared bus). Ending a session made in another process would not disconnect its sockets here;
// the per-request and per-authenticate database check still refuses them.
// ─────────────────────────────────────────────────────────────────────────────

let io = null;

/** Called by socketService.initSocket(). */
export function registerIO(server) { io = server; }

/**
 * An admin changed or removed this person: every socket of that staff user
 * ({ userId }) or agent ({ agentId }) gets 'client:revoked' { reason } and leaves every
 * room (agent:<id>, supervisors, subscribers, …). The client then authenticates again
 * and the server re-checks the database (someone who may no longer sign in is
 * refused). Never touches a call or FreeSWITCH.
 * @returns {number} how many sockets were revoked
 */
export function revokeSockets(target = {}, reason = 'access_changed', { endedBy, code = 'session_revoked' } = {}) {
  const sockets = io?.sockets?.sockets;
  if (!sockets) return 0;
  if (target?.sid) return revokeSession(sockets, target.sid, reason, endedBy, code);
  const { userId, agentId } = target || {};
  if (userId == null && agentId == null) return 0;
  let n = 0;
  for (const socket of sockets.values()) {
    const match = (userId != null && socket.userId != null && Number(socket.userId) === Number(userId))
      || (agentId != null && socket.agentId != null && String(socket.agentId) === String(agentId));
    if (!match) continue;
    socket.authSeq = (socket.authSeq || 0) + 1;   // a sign-in still waiting for the database no longer counts
    for (const room of [...socket.rooms]) if (room !== socket.id) socket.leave(room);
    socket.agentId = undefined;
    socket.userId = undefined;
    socket.isSupervisor = false;
    socket.emit('client:revoked', { reason });
    n++;
  }
  if (n) console.log(`[socket] revoked ${n} socket(s): ${reason}`);
  return n;
}

/**
 * 0d §2.4 / §8: a sign-in session ended. Every socket of that session (socket.sid is set
 * before the awaited sign-in check, so a check still waiting is caught too) gets
 * 'client:revoked' { reason, code: 'session_revoked', endedBy? } and is then disconnected.
 * Never touches a call or FreeSWITCH.
 * §8 Renew: code 'session_renewed' — the same notice, but the socket stays connected (the
 * client re-authenticates with its new token; nothing ended for the person).
 */
function revokeSession(sockets, sid, reason, endedBy, code = 'session_revoked') {
  let n = 0;
  for (const socket of [...sockets.values()]) {
    if (socket.sid !== sid) continue;
    socket.authSeq = (socket.authSeq || 0) + 1;   // a sign-in still waiting for the database no longer counts
    for (const room of [...socket.rooms]) if (room !== socket.id) socket.leave(room);
    socket.agentId = undefined;
    socket.userId = undefined;
    socket.sid = undefined;
    socket.isSupervisor = false;
    const payload = { reason, code };
    if (reason === 'ended' && endedBy) payload.endedBy = String(endedBy);
    socket.emit('client:revoked', payload);
    if (code === 'session_revoked') socket.disconnect?.(true);
    n++;
  }
  if (n) console.log(`[socket] session ${code === 'session_revoked' ? 'ended' : 'renewed'}: ${n} socket(s) (${reason})`);
  return n;
}
