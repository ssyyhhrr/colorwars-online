import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Server as IOServer } from "socket.io";
import { DEFAULT_PORT, listenWithFallback } from "./port";
import { ANCHOR, hasAnchor, roomLineFor, withRoomLine } from "./preview";
import { type Server, registerHandlers, roomFacts } from "./rooms";

const dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const httpServer = createServer(app);
const io: Server = new IOServer(httpServer);

const clientDist = path.resolve(dirname, "../client/dist");

/**
 * The id of the client build being served, or null when there is none to serve
 * (the dev server hands out the page instead). Read once, for the same reason
 * as index.html below.
 */
const buildIdPath = path.join(clientDist, "build-id.txt");
const buildId = fs.existsSync(buildIdPath) ? fs.readFileSync(buildIdPath, "utf8").trim() : null;

// For the Docker HEALTHCHECK and anything else that only wants to know the
// server is up. Ahead of the page routes, which answer every path.
app.get("/healthz", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.type("text").send("ok");
});

io.on("connection", (socket) => {
  // First, so it is the first thing a tab hears — before any room state that an
  // out-of-date page would draw wrongly. Every connection, reconnects included:
  // a tab left asleep through a deploy only finds out when it reconnects.
  if (buildId) socket.emit("server:build", buildId);
  registerHandlers(io, socket);
});

if (fs.existsSync(clientDist)) {
  const indexPath = path.join(clientDist, "index.html");
  // Read once. The page is only rebuilt by a build, and a build is followed by
  // a restart — the same lifetime the static handler below assumes.
  const indexHtml = fs.readFileSync(indexPath, "utf8");
  if (!hasAnchor(indexHtml)) {
    console.warn(`index.html no longer contains \`${ANCHOR}\` — links to a room will not name it.`);
  }

  /**
   * A link to a room, being fetched by whatever is about to draw a preview of
   * it. Ahead of the static handler, which would otherwise answer `/` with the
   * page exactly as it was built.
   *
   * Everything else — the app itself, every asset, a link to the game with no
   * room on it — falls straight through to the file on disk.
   */
  app.get(["/", "/index.html"], (req, res, next) => {
    const room = roomFacts(req.query["room"]);
    if (!room) return next();
    // What this says stops being true when the room does, which could be in a
    // few minutes. Nothing in front of us should be keeping a copy.
    res.set("Cache-Control", "no-store");
    res.type("html").send(withRoomLine(indexHtml, roomLineFor(room)));
  });

  app.use(express.static(clientDist));
  app.get("*", (_req, res) => res.sendFile(indexPath));
} else {
  app.get("/", (_req, res) =>
    res
      .status(200)
      .send('Color Wars server is running. Build the client with "npm run build" or use "npm run dev".'),
  );
}

// A host that assigns PORT routes traffic to exactly that port, so wandering to
// another one would leave the app silently unreachable. Only scan when we picked
// the port ourselves.
const assignedPort = process.env["PORT"] ? Number(process.env["PORT"]) : null;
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
    if (process.env["COLORWARS_ANNOUNCE_PORT"] === "1") console.log(`COLORWARS_PORT=${port}`);
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
