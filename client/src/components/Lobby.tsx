import type { RoomView } from '../../../shared/types';
import { gridSizeFor } from '../../../shared/game';
import { colorFor } from '../colors';

export default function Lobby({
  room,
  playerId,
  onStart,
  onKick,
  onLeave,
  onToast,
}: {
  room: RoomView;
  playerId: string;
  onStart: () => void;
  onKick: (id: string) => void;
  onLeave: () => void;
  onToast: (msg: string) => void;
}) {
  const isHost = playerId === room.hostId;
  const size = gridSizeFor(Math.max(2, room.players.length));

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(room.code);
      onToast('Room code copied!');
    } catch {
      onToast(`Room code: ${room.code}`);
    }
  };

  return (
    <div className="card lobby">
      <h2>Room code</h2>
      <button className="room-code" onClick={copyCode} title="Copy to clipboard">
        {room.code}
        <span className="copy-hint">tap to copy</span>
      </button>
      <p className="subtitle">Share this code with friends so they can join.</p>

      <ul className="player-list">
        {room.players.map((p, i) => (
          <li key={p.id} className="player-row">
            <span className="swatch" style={{ backgroundColor: colorFor(i).main }} />
            <span className="player-name">
              {p.name}
              {p.id === playerId && <em> (you)</em>}
            </span>
            {p.id === room.hostId && <span className="badge">Host</span>}
            {isHost && p.id !== playerId && (
              <button className="btn tiny danger" onClick={() => onKick(p.id)}>
                Kick
              </button>
            )}
          </li>
        ))}
      </ul>

      <p className="grid-hint">
        {room.players.length} player{room.players.length === 1 ? '' : 's'} → {size}×{size} board
      </p>

      {isHost ? (
        <button className="btn primary" disabled={room.players.length < 2} onClick={onStart}>
          {room.players.length < 2 ? 'Waiting for players…' : 'Start game'}
        </button>
      ) : (
        <p className="waiting">Waiting for the host to start…</p>
      )}

      <button className="btn subtle" onClick={onLeave}>
        Leave room
      </button>
    </div>
  );
}
