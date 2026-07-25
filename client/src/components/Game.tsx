import { useEffect, useState } from 'react';
import { cellCounts, seatOf } from '../../../shared/game';
import type { GameState, PauseInfo } from '../../../shared/types';
import type { MoveEvent } from '../App';
import { GREY, colorFor } from '../colors';
import Board from './Board';

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  const secs = Math.max(0, Math.ceil((deadline - now) / 1000));
  return <span className={`timer${secs <= 10 ? ' low' : ''}`}>{secs}s</span>;
}

export default function Game({
  game,
  moveEvent,
  roomCode,
  playerId,
  hostId,
  pauses,
  turnDeadline,
  onMove,
  onKick,
  onPlayAgain,
  onLeave,
}: {
  game: GameState;
  moveEvent: MoveEvent | null;
  roomCode: string;
  playerId: string;
  hostId: string;
  pauses: PauseInfo[];
  turnDeadline: number | null;
  onMove: (r: number, c: number) => void;
  onKick: (id: string) => void;
  onPlayAgain: () => void;
  onLeave: () => void;
}) {
  const myIndex = seatOf(game, playerId);
  const me = myIndex >= 0 ? game.players[myIndex] : null;
  const isHost = playerId === hostId;
  const paused = pauses.length > 0;
  const ended = game.phase === 'ended';
  const counts = cellCounts(game);
  const current = game.players[game.currentTurn];
  const myTurn = !ended && !paused && game.currentTurn === myIndex && me?.status === 'active';

  let banner: string;
  if (ended) {
    banner = game.winner != null ? `${game.players[game.winner].name} wins!` : 'Nobody wins…';
  } else if (paused) {
    banner = 'Game paused';
  } else if (game.phase === 'placement') {
    banner = myTurn
      ? 'Your turn — place your starting circle on any empty square'
      : `${current?.name} is placing their starting circle…`;
  } else if (myTurn) {
    banner = 'Your turn — tap one of your circles';
  } else {
    banner = `${current?.name}'s turn`;
  }

  return (
    <div className="game">
      <div className="game-top">
        <span className="room-tag">Room {roomCode}</span>
        <button className="btn tiny subtle" onClick={onLeave}>
          Leave
        </button>
      </div>

      <div className="chips">
        {game.players.map((p, i) => {
          const color = p.status === 'abandoned' ? GREY : colorFor(i);
          const classes = [
            'chip',
            !ended && !paused && i === game.currentTurn && p.status === 'active' ? 'current' : '',
            p.status === 'eliminated' ? 'eliminated' : '',
            p.status === 'abandoned' ? 'abandoned' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <div key={p.id} className={classes} style={{ borderColor: color.main }}>
              <span className="swatch" style={{ backgroundColor: color.main }} />
              <span className="chip-name">
                {p.name}
                {i === myIndex ? ' (you)' : ''}
              </span>
              <span className="chip-count">{counts[i]}</span>
            </div>
          );
        })}
      </div>

      <div className={`turn-banner${myTurn ? ' mine' : ''}`}>
        <span>{banner}</span>
        {!ended && !paused && turnDeadline != null && <Countdown deadline={turnDeadline} />}
      </div>

      <div className="board-wrap">
        <Board game={game} moveEvent={moveEvent} myIndex={myIndex} canPlay={!!myTurn} onCell={onMove} />

        {paused && !ended && (
          <div className="overlay">
            <div className="overlay-card">
              <h3>Game paused</h3>
              {pauses.map((p) => (
                <div key={p.playerId} className="pause-row">
                  <span>
                    Waiting for <strong>{p.playerName}</strong> to reconnect…{' '}
                    <Countdown deadline={p.deadline} />
                  </span>
                  {isHost && (
                    <button className="btn tiny danger" onClick={() => onKick(p.playerId)}>
                      Kick now
                    </button>
                  )}
                </div>
              ))}
              <p className="overlay-note">
                If they don't come back, their circles turn grey and stay capturable.
              </p>
            </div>
          </div>
        )}

        {ended && (
          <div className="overlay">
            <div className="overlay-card">
              {game.winner != null ? (
                <>
                  <span
                    className="winner-swatch"
                    style={{ backgroundColor: colorFor(game.winner).main }}
                  />
                  <h3>
                    {game.winner === myIndex ? 'You win! 🎉' : `${game.players[game.winner].name} wins!`}
                  </h3>
                </>
              ) : (
                <h3>Game over</h3>
              )}
              {isHost ? (
                <button className="btn primary" onClick={onPlayAgain}>
                  Back to lobby
                </button>
              ) : (
                <p className="waiting">Waiting for the host…</p>
              )}
              <button className="btn subtle" onClick={onLeave}>
                Leave
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
