import { PLAYER_COLORS, colorFor } from '../../../shared/colors';
import { gridSizeFor } from '../../../shared/game';
import { MAP_SHAPES, mapShapeLabel, playableMask } from '../../../shared/mapShapes';
import { TIME_CONTROLS, timeControlLabel } from '../../../shared/timeControls';
import { TOURNAMENT_ROUNDS, tournamentLabel } from '../../../shared/tournament';
import type { LobbyPlayer, RoomView } from '../../../shared/types';
import { roomLink } from '../App';
import { copyText } from '../clipboard';
import MiniBoard, { type MiniFrame } from './MiniBoard';

/**
 * The masks, drawn as bare boards, cached per shape and width at module scope.
 *
 * A tile is drawn at the width this room would actually deal, so the six of
 * them do reshuffle as people join and leave — that is wanted. The tile is a
 * picture of the board you are about to play on, and a picture that moves is
 * better than a picture of a different board: the heart is drawn per size and
 * the cross's arms fatten at eleven, so a fixed width would show several shapes
 * as something the room would never deal.
 *
 * Cached so a frame array keeps the same identity across renders — `MiniBoard`
 * only starts its animation loop when there is more than one frame, and a fresh
 * array every render would restart its effect for nothing. `playableMask` is
 * memoised itself, so the cost this saves is identity, not the mask.
 */
const previews = new Map<string, MiniFrame[]>();

function previewFrames(shapeId: string, size: number): MiniFrame[] {
  const key = `${shapeId}:${size}`;
  const cached = previews.get(key);
  if (cached) return cached;
  const built: MiniFrame[] = [
    playableMask(shapeId, size).map((row) =>
      row.map((playable) =>
        playable ? { color: null, dots: 0 } : { color: null, dots: 0, void: true },
      ),
    ),
  ];
  previews.set(key, built);
  return built;
}

export default function Lobby({
  room,
  playerId,
  onStart,
  onKick,
  onColor,
  onTimeControl,
  onTournament,
  onMapShape,
  onChaos,
  onTeams,
  onLeave,
  onToast,
}: {
  room: RoomView;
  playerId: string;
  onStart: () => void;
  onKick: (id: string) => void;
  onColor: (color: number) => void;
  onTimeControl: (id: string | null) => void;
  onTournament: (rounds: number | null) => void;
  onMapShape: (id: string) => void;
  onChaos: (on: boolean) => void;
  onTeams: (on: boolean) => void;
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
  /**
   * Everybody on each colour, yourself included, in join order — and the
   * colours in the order somebody first picked them. In team mode a colour is a
   * team, so this is the teams.
   */
  const byColor = new Map<number, LobbyPlayer[]>();
  for (const p of room.players) byColor.set(p.color, [...(byColor.get(p.color) ?? []), p]);
  const teamSizes = [...byColor.values()].map((g) => g.length).sort((a, b) => b - a);
  // What the table is about to play, as it is said out loud: 2v2, 2v1, 2v2v2.
  const teamSummary = teamSizes.join('v');
  const tooFewTeams = room.teamMode && byColor.size < 2;
  // Only even splits start; the server says why, see `game:start`.
  const unevenTeams = room.teamMode && !tooFewTeams && new Set(teamSizes).size > 1;
  // Openings actually going down, which is what the board is sized for: every
  // team places as many as the biggest team has members.
  const openings = room.teamMode
    ? byColor.size * Math.max(1, ...teamSizes)
    : room.players.length;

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

  const playerRow = (p: LobbyPlayer) => (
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
  );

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

      {room.teamMode ? (
        /* Grouped by colour, so everybody — host or not — can see the teams at
           a glance before Start: a swatch heading per team, its members under
           it, and the split said out loud at the top. */
        <div className="team-list">
          <p className="team-summary">
            {tooFewTeams
              ? `${teamSummary} — pick at least two teams`
              : unevenTeams
                ? `${teamSummary} — teams must be the same size`
                : teamSummary}
          </p>
          {[...byColor.entries()].map(([color, members]) => (
            <div key={color} className="team-group">
              <p className="team-head">
                <span className="swatch" style={{ backgroundColor: colorFor(color).main }} />
                {colorFor(color).name}
              </p>
              <ul className="player-list">{members.map(playerRow)}</ul>
            </div>
          ))}
        </div>
      ) : (
        <ul className="player-list">{room.players.map(playerRow)}</ul>
      )}

      {/* Between the players and the picker, because it changes what the picker
          means: with teams on, the colour you pick is the team you are on. */}
      <div className="team-pick">
        <p className="pick-label" id="team-pick-label">
          Mode
        </p>
        {isHost ? (
          <div className="time-row team-row" role="group" aria-labelledby="team-pick-label">
            {[false, true].map((on) => (
              <button
                key={on ? 'teams' : 'ffa'}
                type="button"
                aria-pressed={room.teamMode === on}
                className={`time-opt${room.teamMode === on ? ' picked' : ''}`}
                onClick={() => onTeams(on)}
              >
                {on ? 'Teams' : 'Free-for-all'}
              </button>
            ))}
          </div>
        ) : (
          /* Not theirs to set, but theirs to know: whether the colour they pick
             puts them on somebody's side is the whole of the next row. */
          <p className="team-set">{room.teamMode ? 'Teams' : 'Free-for-all'}</p>
        )}
      </div>

      {me && (
        <div className="color-pick">
          <p className="pick-label" id="color-pick-label">
            {room.teamMode ? 'Your team' : 'Your colour'}
          </p>
          {/* A group of toggles rather than a radiogroup: these are tabbed
              through one by one, and radio roles would promise the arrow-key
              behaviour that goes with them. */}
          <div className="swatch-row" role="group" aria-labelledby="color-pick-label">
            {PLAYER_COLORS.map((c, i) => {
              const mine = me.color === i;
              if (room.teamMode) {
                // Every colour stays pickable — picking one is joining that
                // team — and carries how many are on it already.
                const on = byColor.get(i) ?? [];
                const names = on.map((p) => p.name).join(', ');
                return (
                  <button
                    key={c.name}
                    type="button"
                    aria-pressed={mine}
                    className={`swatch-pick${mine ? ' mine' : ''}`}
                    style={{ backgroundColor: c.main }}
                    onClick={() => !mine && onColor(i)}
                    aria-label={on.length ? `${c.name} team — ${names}` : `${c.name} team`}
                    title={on.length ? `${c.name}: ${names}` : c.name}
                  >
                    {on.length > 0 && (
                      <span className="swatch-count" aria-hidden="true">
                        {on.length}
                      </span>
                    )}
                  </button>
                );
              }
              const holder = heldBy.get(i);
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

      <div className="time-pick">
        <p className="pick-label" id="cup-pick-label">
          Tournament
        </p>
        {isHost ? (
          <div className="time-row cup-row" role="group" aria-labelledby="cup-pick-label">
            {/* A single game heads the row rather than sitting off on its own:
                it is one of the settings, not the absence of the setting —
                exactly as "No clock" is. */}
            {[null, ...TOURNAMENT_ROUNDS].map((rounds) => (
              <button
                key={rounds ?? 'single'}
                type="button"
                aria-pressed={room.tournamentRounds === rounds}
                className={`time-opt${room.tournamentRounds === rounds ? ' picked' : ''}`}
                onClick={() => onTournament(rounds)}
              >
                {tournamentLabel(rounds)}
              </button>
            ))}
          </div>
        ) : (
          /* Not theirs to set, but theirs to know: sitting down to one game and
             finding yourself in a cup of seven is a nasty surprise. */
          <p className="time-set">{tournamentLabel(room.tournamentRounds)}</p>
        )}
      </div>

      <div className="map-pick">
        <p className="pick-label" id="map-pick-label">
          Map shape
        </p>
        {isHost ? (
          /* Six tiles in two rows of three, the same grid the clock uses. Each
             one is the mask itself rather than a drawing of it, so a shape can
             never be previewed as something it no longer is — and it is the
             mask at the width this room would deal, so the tile is the board
             this table would get rather than some other table's. Each tile
             fills the same box, so a narrower board simply gets fatter
             squares, exactly as the real board does. */
          <div className="map-row" role="group" aria-labelledby="map-pick-label">
            {MAP_SHAPES.map((shape) => (
              <button
                key={shape.id}
                type="button"
                aria-pressed={room.mapShapeId === shape.id}
                className={`map-opt${room.mapShapeId === shape.id ? ' picked' : ''}`}
                onClick={() => onMapShape(shape.id)}
              >
                <MiniBoard
                  frames={previewFrames(shape.id, gridSizeFor(openings, shape.id))}
                  label={shape.label}
                  className="preview"
                  decorative
                />
                {shape.label}
              </button>
            ))}
          </div>
        ) : (
          /* Not theirs to set, but theirs to know: the board they are about to
             play on is half of what the game is. */
          <p className="map-set">{mapShapeLabel(room.mapShapeId)}</p>
        )}
      </div>

      {/* Last of the settings, because it is a yes or no rather than a choice
          from a set — so it reads as a modifier on everything above it. */}
      <div className="chaos-pick">
        <p className="pick-label" id="chaos-pick-label">
          Chaos mode
        </p>
        {isHost ? (
          <div className="time-row chaos-row" role="group" aria-labelledby="chaos-pick-label">
            {[false, true].map((on) => (
              <button
                key={on ? 'on' : 'off'}
                type="button"
                aria-pressed={room.chaos === on}
                className={`time-opt${room.chaos === on ? ' picked' : ''}`}
                onClick={() => onChaos(on)}
              >
                {on ? 'Power-ups' : 'Off'}
              </button>
            ))}
          </div>
        ) : (
          /* Not theirs to set, but very much theirs to know: a board that
             sprouts power-ups is a different game, and finding that out once
             the first one lands is a nasty surprise. */
          <p className="chaos-set">{room.chaos ? 'Power-ups' : 'Off'}</p>
        )}
      </div>

      {isHost ? (
        <button
          className="btn primary"
          disabled={room.players.length < 2 || tooFewTeams || unevenTeams}
          onClick={onStart}
        >
          {room.players.length < 2
            ? 'Waiting for players…'
            : tooFewTeams
              ? 'Pick at least two teams'
              : unevenTeams
                ? 'Teams must be the same size'
                : 'Start game'}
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
