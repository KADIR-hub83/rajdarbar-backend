import { EventEmitter } from 'node:events';
/** In-process bus; the WebSocket server forwards these to connected admin dashboards. */
export const bus = new EventEmitter();
export const emitActivity = (event: string) => bus.emit('activity', { event, at: new Date().toISOString() });
