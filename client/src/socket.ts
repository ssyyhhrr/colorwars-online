import { io } from 'socket.io-client';

// Same-origin in production; the Vite dev server proxies /socket.io to :3001.
export const socket = io();
