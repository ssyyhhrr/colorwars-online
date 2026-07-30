import { io } from 'socket.io-client';

// Same-origin in production; the Vite dev server proxies /socket.io to :3001.
export const socket = io();

/**
 * Somebody is asking for a seat this tab is holding, and the server wants to
 * know whether anybody is still in it before it decides. Answering is the whole
 * of it — that a reply comes back at all is the answer.
 *
 * On the socket rather than on a screen, because it has to be answered whatever
 * this tab happens to be showing. A tab sitting on the home screen still holds
 * its seat until it says otherwise, and one that went quiet while a game was up
 * would be giving that seat away to whoever asked next.
 */
socket.on('room:probe', (ack: () => void) => {
  if (typeof ack === 'function') ack();
});
