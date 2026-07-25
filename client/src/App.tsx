import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  GameState,
  GameUpdate,
  MoveBroadcast,
  PauseInfo,
  RoomView,
} from '../../shared/types';
import { GREY, NEUTRAL_PAGE, colorFor } from './colors';
import Game from './components/Game';
import Home from './components/Home';
import Lobby from './components/Lobby';
import { socket } from './socket';

const SESSION_KEY = 'colorwars-session';

interface Session {
  code: string;
  playerId: string;
  name: string;
}

function loadSession(): Session | null {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
  } catch {
    return null;
  }
}

function saveSession(s: Session): void {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
}

function clearSession(): void {
  localStorage.removeItem(SESSION_KEY);
}

export interface MoveEvent {
  seq: number;
  move: MoveBroadcast;
  game: GameState;
}

type Screen = 'home' | 'lobby' | 'game';

export default function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [room, setRoom] = useState<RoomView | null>(null);
  const [game, setGame] = useState<GameState | null>(null);
  const [hostId, setHostId] = useState('');
  const [playerId, setPlayerId] = useState('');
  const [moveEvent, setMoveEvent] = useState<MoveEvent | null>(null);
  const [turnDeadline, setTurnDeadline] = useState<number | null>(null);
  const [pauses, setPauses] = useState<PauseInfo[]>([]);
  const [toast, setToast] = useState('');
  const [connected, setConnected] = useState(socket.connected);

  const seqRef = useRef(0);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3500);
  }, []);

  const resetToHome = useCallback(
    (msg?: string) => {
      setRoom(null);
      setGame(null);
      setMoveEvent(null);
      setPauses([]);
      setTurnDeadline(null);
      setPlayerId('');
      setScreen('home');
      if (msg) showToast(msg);
    },
    [showToast],
  );

  useEffect(() => {
    function onConnect() {
      setConnected(true);
      const session = loadSession();
      if (!session) return;
      socket.emit('room:rejoin', { code: session.code, playerId: session.playerId }, (res: any) => {
        if (!res?.ok) {
          clearSession();
          setScreen((s) => (s === 'home' ? s : 'home'));
          return;
        }
        setPlayerId(res.playerId);
        setRoom(res.room);
        setHostId(res.room.hostId);
        setPauses(res.pauses ?? []);
        setTurnDeadline(res.turnDeadline ?? null);
        setMoveEvent(null);
        if (res.game) {
          setGame(res.game);
          setScreen('game');
        } else {
          setGame(null);
          setScreen('lobby');
        }
      });
    }

    function onDisconnect() {
      setConnected(false);
    }

    function onRoomUpdate(view: RoomView) {
      setRoom(view);
      setHostId(view.hostId);
      if (view.status === 'lobby') {
        setGame(null);
        setMoveEvent(null);
        setPauses([]);
        setTurnDeadline(null);
        setScreen((s) => (s === 'home' ? s : 'lobby'));
      }
    }

    function onGameStarted(payload: {
      game: GameState;
      turnDeadline: number | null;
      pauses: PauseInfo[];
      hostId: string;
    }) {
      setGame(payload.game);
      setHostId(payload.hostId);
      setTurnDeadline(payload.turnDeadline);
      setPauses(payload.pauses);
      setMoveEvent(null);
      setScreen('game');
    }

    function onGameUpdate(u: GameUpdate) {
      setHostId(u.hostId);
      setTurnDeadline(u.turnDeadline);
      setPauses(u.pauses);
      setGame(u.game);
      if (u.reason === 'move' && u.move) {
        seqRef.current += 1;
        setMoveEvent({ seq: seqRef.current, move: u.move, game: u.game });
      } else {
        setMoveEvent(null);
        if (u.reason === 'skip' && u.skippedPlayer != null) {
          showToast(`${u.game.players[u.skippedPlayer]?.name ?? 'A player'} ran out of time`);
        }
        if (u.reason === 'abandon' && u.abandonedPlayer != null && u.abandonedPlayer >= 0) {
          showToast(`${u.game.players[u.abandonedPlayer]?.name ?? 'A player'} left the game`);
        }
      }
    }

    function onKicked() {
      clearSession();
      resetToHome('You were removed from the room');
    }

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('room:update', onRoomUpdate);
    socket.on('game:started', onGameStarted);
    socket.on('game:update', onGameUpdate);
    socket.on('room:kicked', onKicked);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('room:update', onRoomUpdate);
      socket.off('game:started', onGameStarted);
      socket.off('game:update', onGameUpdate);
      socket.off('room:kicked', onKicked);
    };
  }, [resetToHome, showToast]);

  const createRoom = (name: string) => {
    socket.emit('room:create', { name }, (res: any) => {
      if (!res?.ok) return showToast(res?.error ?? 'Could not create room');
      saveSession({ code: res.code, playerId: res.playerId, name });
      setPlayerId(res.playerId);
      setRoom(res.room);
      setHostId(res.room.hostId);
      setScreen('lobby');
    });
  };

  const joinRoom = (code: string, name: string) => {
    socket.emit('room:join', { code, name }, (res: any) => {
      if (!res?.ok) return showToast(res?.error ?? 'Could not join room');
      saveSession({ code: res.code, playerId: res.playerId, name });
      setPlayerId(res.playerId);
      setRoom(res.room);
      setHostId(res.room.hostId);
      setScreen('lobby');
    });
  };

  const startGame = () => {
    socket.emit('game:start', (res: any) => {
      if (!res?.ok) showToast(res?.error ?? 'Could not start the game');
    });
  };

  const makeMove = (r: number, c: number) => {
    socket.emit('game:move', { r, c }, (res: any) => {
      if (!res?.ok && res?.error) showToast(res.error);
    });
  };

  const kickPlayer = (id: string) => socket.emit('room:kick', { playerId: id });

  const playAgain = () => socket.emit('game:playAgain');

  const leaveRoom = () => {
    socket.emit('room:leave');
    clearSession();
    resetToHome();
  };

  let pageBg = NEUTRAL_PAGE;
  if (screen === 'game' && game) {
    if (game.phase === 'ended') {
      pageBg = game.winner != null ? colorFor(game.winner).page : GREY.page;
    } else {
      const current = game.players[game.currentTurn];
      pageBg = current?.status === 'active' ? colorFor(game.currentTurn).page : GREY.page;
    }
  }

  return (
    <div className="app" style={{ backgroundColor: pageBg }}>
      {!connected && <div className="banner">Connection lost — reconnecting…</div>}
      {toast && <div className="toast">{toast}</div>}

      <main className="content">
        {screen === 'home' && <Home onCreate={createRoom} onJoin={joinRoom} />}
        {screen === 'lobby' && room && (
          <Lobby
            room={room}
            playerId={playerId}
            onStart={startGame}
            onKick={kickPlayer}
            onLeave={leaveRoom}
            onToast={showToast}
          />
        )}
        {screen === 'game' && game && room && (
          <Game
            game={game}
            moveEvent={moveEvent}
            roomCode={room.code}
            playerId={playerId}
            hostId={hostId}
            pauses={pauses}
            turnDeadline={turnDeadline}
            onMove={makeMove}
            onKick={kickPlayer}
            onPlayAgain={playAgain}
            onLeave={leaveRoom}
          />
        )}
      </main>

      <footer className="footer">
        Inspired by “Color Wars” from the{' '}
        <a
          href="https://apps.apple.com/us/app/1-2-3-4-player-games/id1635978552"
          target="_blank"
          rel="noreferrer"
        >
          1 2 3 4 Player Games
        </a>{' '}
        app
      </footer>
    </div>
  );
}
