# Color Wars Online

An online multiplayer chain-reaction strategy game for 2–8 players. Create a room, share the
4-letter code with friends, and take over the whole board.

Inspired by "Color Wars" from the
[1 2 3 4 Player Games](https://apps.apple.com/us/app/1-2-3-4-player-games/id1635978552) app.

## How to play

- Each player starts by placing a circle with **3 dots** anywhere on the empty board.
- On every later turn you tap **one of your own circles** to add a dot.
- A circle that reaches **4 dots explodes**, sending one dot into each cardinal neighbour.
  Neighbouring circles are captured (they become your colour) and gain a dot — which can set
  off **chain reactions**.
- A player with no circles left is eliminated. Last player standing wins.

Board size scales with the player count: 5×5 (2 players), 7×7 (3–4), 9×9 (5–6), 11×11 (7–8).

Turns have a **30 second** timer — take too long and your turn is skipped. If a player
disconnects, the game pauses for up to 60 seconds; if they don't return (or the host kicks
them), their circles turn grey but stay on the board and can be captured like any other.

## Development

```bash
npm install
npm run dev        # server on :3001, client (with HMR) on http://localhost:5173
```

Both ports fall back automatically if something else is already using them: the game server
walks up from 3001 (3002, 3003, …) and Vite picks its own free port. The dev script waits for
the server to report the port it actually got and points the client's proxy at it, so you can
run this alongside other local apps without configuring anything. Watch the startup output for
the URL to open.

## Production

```bash
npm run build      # builds the client to client/dist
npm start          # serves the built client + game server on :3001 (or $PORT)
```

The whole app is a single Node process (Express + Socket.IO), so it can be deployed to any
host that supports WebSockets (Render, Railway, Fly.io, a VPS, …).

If `PORT` is set (as hosting platforms do), the server binds to exactly that port and fails
loudly if it is taken — a host routes traffic to the port it assigned, so quietly moving
elsewhere would make the app unreachable. Fallback only applies when we choose the port.

## Tests

`scripts/e2e.ts` plays a full two-player game over real sockets (create/join room, placements,
explosions, disconnect → pause → rejoin → resume, leave → abandon → win). Start a server on
port 3101 first, then run `npm run e2e`. Set `E2E_URL` to test a different address — pointing
it at the Vite dev server also exercises the WebSocket proxy.

## Project layout

- `shared/` — game rules engine and types used by both server and client
- `server/` — Express + Socket.IO server: rooms, turn timers, reconnect/pause handling
- `client/` — React + Vite front end
