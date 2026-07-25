// End-to-end smoke test. Start a server first, then run the test:
//   PORT=3101 npm start        (PowerShell: $env:PORT='3101'; npm start)
//   npm run e2e
import { io, Socket } from 'socket.io-client';

// Point at a running server, or at the Vite dev server to exercise its proxy too.
const URL = process.env.E2E_URL ?? 'http://localhost:3101';

function emitAck(sock: Socket, event: string, payload?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`ack timeout: ${event}`)), 5000);
    if (payload === undefined) {
      sock.emit(event, (res: any) => {
        clearTimeout(t);
        resolve(res);
      });
    } else {
      sock.emit(event, payload, (res: any) => {
        clearTimeout(t);
        resolve(res);
      });
    }
  });
}

function waitFor(sock: Socket, event: string, pred: (p: any) => boolean = () => true): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`event timeout: ${event}`)), 6000);
    const handler = (payload: any) => {
      if (!pred(payload)) return;
      clearTimeout(t);
      sock.off(event, handler);
      resolve(payload);
    };
    sock.on(event, handler);
  });
}

let failures = 0;
function check(label: string, cond: boolean) {
  if (cond) console.log(`  ok  ${label}`);
  else {
    failures++;
    console.error(`FAIL  ${label}`);
  }
}

async function main() {
  const alice = io(URL);
  const bob = io(URL);

  // create + join
  const created = await emitAck(alice, 'room:create', { name: 'Alice' });
  check('room created', created.ok && typeof created.code === 'string' && created.code.length === 4);
  const code = created.code;

  const bobUpdate = waitFor(alice, 'room:update', (v) => v.players.length === 2);
  const joined = await emitAck(bob, 'room:join', { code, name: 'Bob' });
  check('bob joined', joined.ok);
  await bobUpdate;
  check('alice saw bob join', true);

  // start
  const started = Promise.all([waitFor(alice, 'game:started'), waitFor(bob, 'game:started')]);
  const startRes = await emitAck(alice, 'game:start');
  check('game started', startRes.ok);
  const [gsA] = await started;
  check('5x5 board', gsA.game.size === 5);
  check('placement phase', gsA.game.phase === 'placement');
  check('turn deadline set', typeof gsA.turnDeadline === 'number');

  // wrong-turn move rejected
  const badMove = await emitAck(bob, 'game:move', { r: 0, c: 0 });
  check('out-of-turn move rejected', !badMove.ok);

  // placements (far apart so the first explosion does not end the game)
  let upd = waitFor(bob, 'game:update', (u) => u.reason === 'move');
  check('alice placement ok', (await emitAck(alice, 'game:move', { r: 2, c: 2 })).ok);
  let u = await upd;
  check('placement broadcast tap 3 dots', u.move.tap.dots === 3);

  upd = waitFor(alice, 'game:update', (u2) => u2.reason === 'move');
  check('bob placement ok', (await emitAck(bob, 'game:move', { r: 0, c: 0 })).ok);
  u = await upd;
  check('playing phase after placements', u.game.phase === 'playing');
  check("alice's turn", u.game.currentTurn === 0);

  // alice taps her 3-dot circle -> explosion (bob not adjacent, game continues)
  upd = waitFor(bob, 'game:update', (u2) => u2.reason === 'move');
  check('alice tap ok', (await emitAck(alice, 'game:move', { r: 2, c: 2 })).ok);
  u = await upd;
  check('explosion had steps', u.move.steps.length >= 1);
  check('game still playing', u.game.phase === 'playing');
  check('center emptied, neighbours owned by alice', u.game.grid[2][2].owner === null && u.game.grid[1][2].owner === 0);

  // disconnect bob -> pause
  const pauseP = waitFor(alice, 'game:update', (u2) => u2.reason === 'pause');
  bob.disconnect();
  const pu = await pauseP;
  check('pause broadcast with bob listed', pu.pauses.length === 1 && pu.pauses[0].playerName === 'Bob');
  check('turn timer suspended', pu.turnDeadline === null);

  // rejoin -> resume
  const bob2 = io(URL);
  const resumeP = waitFor(alice, 'game:update', (u2) => u2.reason === 'resume');
  const rejoin = await emitAck(bob2, 'room:rejoin', { code, playerId: joined.playerId });
  check('rejoin ok with game snapshot', rejoin.ok && rejoin.game?.phase === 'playing');
  const ru = await resumeP;
  check('resume clears pauses', ru.pauses.length === 0);
  check('turn timer restarted', typeof ru.turnDeadline === 'number');

  // bob (rejoined socket) can move
  upd = waitFor(alice, 'game:update', (u2) => u2.reason === 'move');
  check('bob tap ok after rejoin', (await emitAck(bob2, 'game:move', { r: 0, c: 0 })).ok);
  u = await upd;
  check('bob corner explosion', u.move.steps.length >= 1 && u.game.grid[0][1].owner === 1);

  // explicit leave -> immediate abandon -> alice wins
  const abandonP = waitFor(alice, 'game:update', (u2) => u2.reason === 'abandon');
  bob2.emit('room:leave');
  const au = await abandonP;
  check('bob abandoned on leave', au.game.players[1].status === 'abandoned');
  check('alice wins', au.game.phase === 'ended' && au.game.winner === 0);

  alice.disconnect();
  bob2.disconnect();
  console.log(failures === 0 ? '\nE2E PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E ERROR:', err.message);
  process.exit(1);
});
