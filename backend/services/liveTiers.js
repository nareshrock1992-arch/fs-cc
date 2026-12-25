import { EventEmitter } from 'node:events';

// F-1b: "queue membership changed" signal from the queues controller to the live-event
// router (socketService), so a newly added agent gets content-free queue:changed pings at
// once instead of after the 30 s cache window. Own tiny module: no ESL / Socket.IO imports.
export const tierEvents = new EventEmitter();

export function tiersChanged(queueName) {
  tierEvents.emit('changed', queueName || null);
}
