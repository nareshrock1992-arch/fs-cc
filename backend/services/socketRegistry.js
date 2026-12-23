// ─────────────────────────────────────────────────────────────────────────────
// F-1a D3 — ending a person's live (Socket.IO) access at once.
// Kept apart from socketService.js on purpose: controllers import revokeSockets from
// here without pulling in Socket.IO setup or the FreeSWITCH connection.
// socketService.initSocket() registers the server instance.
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
export function revokeSockets(target = {}, reason = 'access_changed') {
  const sockets = io?.sockets?.sockets;
  if (!sockets) return 0;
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
