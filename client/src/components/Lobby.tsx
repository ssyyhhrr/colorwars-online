import { PLAYER_COLORS, colorFor } from '../../../shared/colors';
import { TIME_CONTROLS, timeControlLabel } from '../../../shared/timeControls';
import type { RoomView } from '../../../shared/types';
import { roomLink } from '../App';
import { copyText } from '../clipboard';

export default function Lobby({
  room,
  playerId,
  onStart,
  onKick,
  onColor,
  onTimeControl,
  onLeave,
  onToast,
}: {
  room: RoomView;
  playerId: string;
  onStart: () => void;
  onKick: (id: string) => void;
  onColor: (color: number) => void;
  onTimeControl: (id: string | null) => void;
  onLeave: () => void;
  onToast: (msg: string) => void;
}) {
  const isHost = playerId === room.hostId;
  const me = room.players.find((p) => p.id === playerId);
  // Who holds each colour, yourself left out — so your own stays pickable and
  // reads as the one you have rather than as one that is spoken for.
  const heldBy = new Map(
    room.players.filter((p) => p.id !== playerId).map((p) => [p.color, p.name]),
  );

  const copyCode = async () => {
    if (await copyText(room.code)) onToast('Room code copied!');
    else onToast(`Room code: ${room.code}`);
  };

  const copyLink = async () => {
    const link = roomLink(room.code);
    if (await copyText(link)) onToast('Invite link copied!');
    // No clipboard access at all — at least show the link so it can be copied by hand.
    else onToast(link);
  };

  return (
    <div className="card lobby">
      <h2>Room code</h2>
      <button className="room-code" onClick={copyCode} title="Copy to clipboard">
        {room.code}
        <span className="copy-hint">tap to copy</span>
      </button>
      <button className="btn copy-link" onClick={copyLink}>
        🔗 Copy invite link
      </button>
      <p className="subtitle">
        Friends with the link join in one tap — or share the code instead.
      </p>

      <ul className="player-list">
        {room.players.map((p) => (
          <li key={p.id} className={`player-row${p.connected ? '' : ' away'}`}>
            <span className="swatch" style={{ backgroundColor: colorFor(p.color).main }} />
            <span className="player-name">
              {p.name}
              {p.id === playerId && <em> (you)</em>}
            </span>
            {/* Only ever the host: nobody else's seat outlives their connection.
                Said plainly, because a name sitting there greyed out with
                nothing happening otherwise looks like a fault. */}
            {!p.connected && <span className="away-note">disconnected</span>}
            {/* Left of the badges, or hard right on a row that has none.
                `.player-name` is the flex child that grows, so DOM order alone
                puts this where it belongs in both cases. Hidden at zero: every
                lobby starts at nothing, and a row of empty trophies before
                anyone has played says less than no trophy at all. */}
            {/* Two or more, never one: a "streak" of one is just a win, and the
                trophy beside it is already saying that. Left of the trophy —
                the run is the louder fact, and it reads first. */}
            {p.streak >= 2 && (
              <span
                className="streak"
                role="img"
                aria-label={`${p.streak} wins in a row`}
              >
                🔥 {p.streak}
              </span>
            )}
            {p.wins > 0 && (
              <span
                className="wins"
                role="img"
                aria-label={`${p.wins} ${p.wins === 1 ? 'win' : 'wins'} in this room`}
              >
                🏆 {p.wins}
              </span>
            )}
            {p.id === room.hostId && <span className="badge">Host</span>}
            {isHost && p.id !== playerId && (
              <button className="btn tiny danger" onClick={() => onKick(p.id)}>
                Kick
              </button>
            )}
          </li>
        ))}
      </ul>

      {me && (
        <div className="color-pick">
          <p className="pick-label" id="color-pick-label">
            Your colour
          </p>
          {/* A group of toggles rather than a radiogroup: these are tabbed
              through one by one, and radio roles would promise the arrow-key
              behaviour that goes with them. */}
          <div className="swatch-row" role="group" aria-labelledby="color-pick-label">
            {PLAYER_COLORS.map((c, i) => {
              const holder = heldBy.get(i);
              const mine = me.color === i;
              return (
                <button
                  key={c.name}
                  type="button"
                  aria-pressed={mine}
                  // Taken colours stay on show rather than disappearing, so the
                  // row does not reshuffle under your finger as people join.
                  disabled={holder !== undefined}
                  className={`swatch-pick${mine ? ' mine' : ''}`}
                  style={{ backgroundColor: c.main }}
                  onClick={() => !mine && onColor(i)}
                  aria-label={holder !== undefined ? `${c.name} — taken by ${holder}` : c.name}
                  title={holder !== undefined ? `Taken by ${holder}` : c.name}
                />
              );
            })}
          </div>
        </div>
      )}

      <div className="time-pick">
        <p className="pick-label" id="time-pick-label">
          Time control
        </p>
        {isHost ? (
          <div className="time-row" role="group" aria-labelledby="time-pick-label">
            {/* Untimed sits at the head of the row rather than off on its own:
                it is one of the settings, not the absence of the setting. */}
            {[null, ...TIME_CONTROLS.map((t) => t.id)].map((id) => (
              <button
                key={id ?? 'none'}
                type="button"
                aria-pressed={room.timeControlId === id}
                className={`time-opt${room.timeControlId === id ? ' picked' : ''}`}
                onClick={() => onTimeControl(id)}
              >
                {timeControlLabel(id)}
              </button>
            ))}
          </div>
        ) : (
          /* Not theirs to set, but very much theirs to know: walking into a
             three-minute game expecting to think it over is a nasty surprise. */
          <p className="time-set">{timeControlLabel(room.timeControlId)}</p>
        )}
      </div>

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
