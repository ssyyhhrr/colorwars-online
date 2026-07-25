import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { DEFAULT_PORT, listenWithFallback } from './port';
import { registerHandlers } from './rooms';

const dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer);

io.on('connection', (socket) => registerHandlers(io, socket));

const clientDist = path.resolve(dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
} else {
  app.get('/', (_req, res) =>
    res
      .status(200)
      .send('Color Wars server is running. Build the client with "npm run build" or use "npm run dev".'),
  );
}

// A host that assigns PORT routes traffic to exactly that port, so wandering to
// another one would leave the app silently unreachable. Only scan when we picked
// the port ourselves.
const assignedPort = process.env.PORT ? Number(process.env.PORT) : null;
const preferred = assignedPort ?? DEFAULT_PORT;

listenWithFallback(httpServer, {
  preferred,
  allowFallback: assignedPort === null,
  onFallback: (busy) => console.log(`Port ${busy} is in use, trying ${busy + 1}…`),
})
  .then((port) => {
    console.log(`Color Wars Online server listening on http://localhost:${port}`);
    // Machine-readable line for scripts/dev.ts, which needs the real port to
    // point the Vite proxy at it.
    if (process.env.COLORWARS_ANNOUNCE_PORT === '1') console.log(`COLORWARS_PORT=${port}`);
  })
  .catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
