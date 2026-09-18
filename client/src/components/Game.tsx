import { useCallback, useEffect, useRef, useState } from 'react';
import { GREY, colorFor } from '../../../shared/colors';
import { cellCounts, seatOf } from '../../../shared/game';
import { placesInRound } from '../../../shared/tournament';
import { POWER_UPS, type PowerUpKind } from '../../../shared/powerups';
import type {
  Callout,
  CalloutKind,
  ClockState,
  GameState,
  LobbyPlayer,
  PauseInfo,
  TournamentStanding,
  TournamentView,
} from '../../../shared/types';
import type { MoveEvent } from '../App';
import { RESULT_BEAT_MS, play } from '../sound';
import Board, { type BoardView } from './Board';
import StartReveal from './StartReveal';

/**
 * The reconnect grace, which is the room waiting rather than a player's own
 * clock — that one is on their chip. What the server sends is how much of it was
 * left when it sent it, and this counts down from when that arrived, exactly as
 * `ClockReadout` does. Neither asks this machine's clock to agree with the
 * server's about what the time is: the same wait has to read the same at every
 * seat, and a table only ever contains one clock that is right.
 */
function Countdown({ remaining, since }: { remaining: number; since?: number }) {
  const [left, setLeft] = useState(remaining);

  useEffect(() => {
    // When what arrived was true. Usually the moment this mounts, because that
    // is the moment it arrived — but a readout that is deliberately kept off
    // the screen for a while after its payload landed has to say so, or it
    // starts its whole wait again from whenever it was finally allowed to draw.
    const arrived = since ?? Date.now();
    const tick = () => setLeft(Math.max(0, remaining - (Date.now() - arrived)));
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, [remaining, since]);

  const secs = Math.ceil(left / 1000);
  return <span className={`timer${secs <= 10 ? ' low' : ''}`}>{secs}s</span>;
}

/**
 * When a clock counts as short of time: it turns red, starts showing tenths,
 * and — for your own — says so out loud. One number for all three, so what you
 * hear and what you see are the same moment by construction.
 */
const LOW_CLOCK_MS = 10_000;

/** Minutes and seconds, until the last ten — where tenths are what you watch. */
function formatClock(ms: number): string {
  if (ms < LOW_CLOCK_MS) return (Math.floor(ms / 100) / 10).toFixed(1);
  const secs = Math.ceil(ms / 1000);
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

/**
 * One seat's clock. What the server sends is what was left the moment it sent
 * it, so the seat holding the clock is run down from when that arrived — nothing
 * here asks the two machines to agree what the time is. Its own component, and
 * its own ticking, so the board is not redrawn ten times a second underneath it.
 */
function ClockReadout({
  clock,
  seat,
  mine,
  revealing,
}: {
  clock: ClockState;
  seat: number;
  /** Whether this clock is the one being spent by whoever is watching it. */
  mine: boolean;
  /** The draw for who opens is still on screen — which is not ours to give away. */
  revealing: boolean;
}) {
  const left = clock.remaining[seat] ?? 0;
  const running = clock.running === seat;
  const [ticked, setTicked] = useState(left);

  useEffect(() => {
    setTicked(left);
    if (!running) return;
    // This effect runs on arrival, so now is when what arrived was true. The
    // clock may not have started yet, in which case the countdown waits.
    const startsAt = Date.now() + clock.startsIn;
    const tick = () => setTicked(Math.max(0, left - Math.max(0, Date.now() - startsAt)));
    tick();
    const t = setInterval(tick, 100);
    return () => clearInterval(t);
  }, [clock, left, running]);

  // A stopped clock is simply what the server said; only the running one is
  // being guessed at between updates.
  const ms = running ? ticked : left;
  // Held clocks are marked only once the wheel has landed: the seat holding it
  // is the seat that opens, and the wheel is meant to be the one to say so.
  const live = running && !revealing;

  /**
   * Your own clock reaching its last ten seconds, said once. Yours only —
   * somebody else running short is not something you can do anything about, and
   * in a four-player room it would go off at three separate moments you had no
   * part in.
   *
   * Once, and not once per turn: below the line is a state rather than an event,
   * and a room that chirped at you every time the board came back would be
   * unbearable long before the clock actually ran out. The readout is red and
   * counting tenths for the whole of the rest of it, which is the reminder. An
   * increment that buys you back over the line re-arms it, because getting out
   * and then falling back in really is the same news a second time.
   *
   * A ref rather than state: nothing on screen turns on it, and re-rendering ten
   * times a second is already more than this readout deserves.
   */
  const warned = useRef(false);
  useEffect(() => {
    if (!mine) return;
    if (ms > LOW_CLOCK_MS) {
      warned.current = false;
      return;
    }
    // Only against a clock that is actually being spent. A stopped one sitting
    // under the line — waiting on somebody else, paused, or a game already over
    // — is not costing anybody anything. Zero has its own sound.
    if (!live || ms <= 0 || warned.current) return;
    warned.current = true;
    play('hurry');
  }, [mine, live, ms]);

  return (
    <span className={`chip-clock${live ? ' running' : ''}${ms <= LOW_CLOCK_MS ? ' low' : ''}`}>
      {formatClock(ms)}
    </span>
  );
}

/**
 * How long the count's pop is held before it eases back, matching the
 * transition on `.chip-count` in the stylesheet.
 *
 * The count now steps in the middle of an animation rather than on the frame a
 * move arrives, and a number that changed instantly there would read as a
 * glitch rather than as a wave landing. Under `prefers-reduced-motion` the
 * stylesheet takes the movement out and leaves the digit, which is the
 * information.
 */
const COUNT_POP_MS = 120;

/**
 * One seat's cell count, which pops as it steps. Its own component so that the
 * pop is driven by the value actually changing rather than by the chips row
 * being redrawn — which happens ten times a second while a clock is running.
 */
function ChipCount({ value }: { value: number }) {
  const [ticked, setTicked] = useState(false);
  // Nothing has stepped yet on the render a chip is born on: a board arriving
  // with counts already on it is not news, and eight chips popping at once as
  // the board deals would be.
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setTicked(true);
    const t = setTimeout(() => setTicked(false), COUNT_POP_MS);
    return () => clearTimeout(t);
  }, [value]);

  return <span className={`chip-count${ticked ? ' ticked' : ''}`}>{value}</span>;
}

/** How long a callout is on screen, matching `callout-rise` in the stylesheet. */
const CALLOUT_MS = 1100;

/**
 * The words. The server ships what happened and whose it was; every sentence a
 * player actually reads is assembled here, as the turn banner below is.
 */
const CALLOUT_TEXT: Record<CalloutKind, string> = {
  bang: 'BANG!',
  'not-enough': 'Not enough!',
  'let-back-in': 'Let back in!',
  // Chaos mode's six, sourced from the table itself so a power-up's name lives
  // in one place — the same strings the how-to-play legend is headed with.
  ...(Object.fromEntries(POWER_UPS.map((p) => [p.kind, p.callout])) as Record<
    PowerUpKind,
    string
  >),
};

interface LiveCallout extends Callout {
  /** Distinct per instance: several identical BANGs are on screen at once. */
  id: number;
}

/** The podium, 1st to 3rd. Indexed by place minus one. */
const MEDALS = ['🥇', '🥈', '🥉'];

/** The same three, for a screen reader — an emoji alone reads as its own name. */
const PLACE_NAMES = ['1st place', '2nd place', '3rd place'];

/**
 * A cup's standings, as they go on the leaderboard between rounds and on the
 * final card. One component for both: the table is the same table, and the only
 * thing that changes is what is written above it.
 *
 * A departed entrant keeps their row, greyed, with the points they banked — the
 * standings have to explain themselves, and a round everybody remembers playing
 * must not vanish from the record. They hold no place and take no medal: their
 * points stand, but they are not racing anybody any more.
 */
function Leaderboard({ standings }: { standings: TournamentStanding[] }) {
  return (
    <ol className="leaderboard">
      {standings.map((s) => (
        <li key={s.playerId} className={`lb-row${s.gone ? ' gone' : ''}`}>
          <span className="lb-place">{s.gone ? '—' : s.place}</span>
          <span className="lb-medal" aria-hidden="true">
            {!s.gone && s.place >= 1 && s.place <= 3 ? MEDALS[s.place - 1] : ''}
          </span>
          <span className="swatch" style={{ backgroundColor: colorFor(s.color).main }} />
          <span className="player-name">{s.name}</span>
          {s.gone && <span className="away-note">left</span>}
          {/* What this round added, beside the total it added to. */}
          {s.gained !== null && <span className="lb-gain">+{s.gained}</span>}
          <span className="lb-points">{s.points}</span>
        </li>
      ))}
    </ol>
  );
}

export default function Game({
  game,
  moveEvent,
  heldUntil,
  settledSeq,
  playerId,
  hostId,
  roomPlayers,
  tournament,
  pauses,
  reveal,
  onRevealDone,
  onSettled,
  onMove,
  onKick,
  onPlayAgain,
  onNextRound,
  onLeave,
}: {
  game: GameState;
  moveEvent: MoveEvent | null;
  /** Straight through to the board; see `Board`'s own note on it. */
  heldUntil: number;
  /**
   * The last move the board has finished playing out. Kept in `App` rather than
   * here because the page background needs the same answer: nothing outside the
   * board may run ahead of it, and there should be one place that says how far
   * along it is.
   */
  settledSeq: number;
  playerId: string;
  hostId: string;
  /** Who is actually connected right now, which the game state does not say. */
  roomPlayers: LobbyPlayer[];
  /** The cup this board is a round of, or null for a single game. */
  tournament: TournamentView | null;
  pauses: PauseInfo[];
  /** Non-null while the wheel showing who starts is on screen. */
  reveal: { spin: number } | null;
  onRevealDone: () => void;
  /** Straight through to the board, and back up to `App`; see `settledSeq`. */
  onSettled: (seq: number) => void;
  onMove: (r: number, c: number) => void;
  onKick: (id: string) => void;
  onPlayAgain: () => void;
  onNextRound: () => void;
  onLeave: () => void;
}) {
  const myIndex = seatOf(game, playerId);
  const me = myIndex >= 0 ? game.players[myIndex] : null;
  const isHost = playerId === hostId;
  const paused = pauses.length > 0;
  const ended = game.phase === 'ended';
  /**
   * The move on screen has not finished crossing the board. The one definition
   * of "nothing out here may run ahead of it" — the counts, the greying, the
   * medals, the chip highlight and the banner all hang off it.
   *
   * The `moveEvent` term matters as much as the sequence one: any update that
   * is not a move clears `moveEvent` and cuts a cascade short, and everything
   * has to snap to the server's truth at that moment rather than sit waiting on
   * a settle that will never arrive.
   */
  const held = moveEvent && settledSeq < moveEvent.seq ? moveEvent : null;
  const holding = held !== null;
  /**
   * Whose turn the board looks like it is on. The state that arrives with a
   * move has already advanced the turn, so during a cascade that is the player
   * *after* the one whose chain is still crossing the screen.
   */
  const shownTurn = held ? held.move.playerIndex : game.currentTurn;
  /** Whether the board has got as far as the ending, rather than the server. */
  const shownEnded = !holding && ended;
  // And whether a move is currently lined up for a turn still to come, which is
  // worth saying in words: a first premove is easily set by accident, and the
  // way back out of one is not something the board can show on its own.
  const [premoveSet, setPremoveSet] = useState(false);
  // The text currently rising off the chips. Board decides when each one is
  // due, since it is the one place that knows when a wave lands on screen.
  const [callouts, setCallouts] = useState<LiveCallout[]>([]);
  /**
   * What the board says it is drawing. The chips are read off this rather than
   * off the game: a move arrives with the state it was played to, so counting
   * that grid puts every post-cascade figure on the chips at the instant the
   * chain sets off. Null only until the board has published for the first time.
   */
  const [view, setView] = useState<BoardView | null>(null);
  const calloutId = useRef(0);
  const calloutTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const showCallout = useCallback((c: Callout) => {
    const id = ++calloutId.current;
    setCallouts((live) => [...live, { ...c, id }]);
    // Expires on its own rather than being cleared with the board: one already
    // on screen when a cascade is cut short is mid-flight, and yanking it reads
    // as a bug. Only the ones that had not fired yet are cancelled, which Board
    // does by tearing down its own timers.
    calloutTimers.current.push(
      setTimeout(() => setCallouts((live) => live.filter((x) => x.id !== id)), CALLOUT_MS),
    );
  }, []);

  useEffect(
    () => () => {
      for (const t of calloutTimers.current) clearTimeout(t);
    },
    [],
  );
  // A decided game is not announced until the board has got there. The result
  // arrives with the move that produced it, so without this the winner is named
  // over the top of a cascade still crossing the screen. An ending that carries
  // no move — someone leaving — has nothing to wait for.
  const showResult = shownEnded;
  const revealing = reveal !== null;
  /**
   * Everyone's wins as they stood when this game began. A snapshot rather than
   * the live figures, because the win is banked the moment the game is decided
   * — which is while the cascade that decided it is still crossing the board.
   * A chip ticking over then would name the winner before the board gets there,
   * and the banner goes to some trouble not to.
   *
   * `Game` is mounted only while the game is on screen and everybody is sent
   * back to the lobby between games, so this initialiser runs once per game and
   * no reset effect is needed.
   */
  const [winsAtStart] = useState(() => new Map(roomPlayers.map((p) => [p.id, p.wins])));

  /**
   * The standings as they stood when this round was dealt, which is what the
   * chips' medals are read off from round 2 on. The same reasoning as
   * `winsAtStart` — but `Game` stays mounted from one round to the next, so this
   * one has to be re-frozen by hand rather than by remounting.
   *
   * Keyed on a board actually being dealt rather than on anything the standings
   * say about themselves. `standings` is rewritten the instant a round is
   * scored, which is while the cascade that decided it is still crossing the
   * board, so re-freezing on any of that would put the round's result on the
   * chips ahead of the board — which is the whole thing the freeze is for.
   *
   * The round number alone is not that signal either: a decider is dealt with
   * the count held where it was, so keying on the round would leave the decider
   * wearing the medals of the round before it, and keying on the decider flag
   * as well re-froze at scoring time — the very moment being guarded against.
   * A board being dealt is the one event that means "these are the standings
   * this round is played from", and the draw for who opens is how it arrives.
   */
  const [frozen, setFrozen] = useState<TournamentStanding[]>(() => tournament?.standings ?? []);
  useEffect(() => {
    if (!revealing) return;
    setFrozen(tournament?.standings ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealing]);

  /**
   * When the leaderboard's countdown was handed to us. `nextIn` is a duration
   * from the moment the server sent it, and the server starts it at the moment
   * the board comes free — but the overlay that shows it is held back until the
   * cascade which decided the round has finished playing out, which is that same
   * moment or later. A countdown that started when the overlay drew would
   * therefore begin a whole animation's length late: it would read eighteen
   * seconds with twelve to go, and still be counting while the next board dealt
   * over the top of it.
   *
   * So it is stamped here, on the render the value actually arrived on, which
   * happens whether or not anything is showing it yet.
   */
  const [nextInAt, setNextInAt] = useState(() => Date.now());
  useEffect(() => {
    setNextInAt(Date.now());
  }, [tournament?.nextIn]);

  /**
   * Round 1 has nothing banked to rank anybody by, so a chip shows the medal for
   * its seat's settled place in the round itself: nothing on an untouched board,
   * and then a medal the moment a place is locked in — bronze on the player who
   * goes out third from last, then silver, then gold on the survivor. Seats
   * knocked out together share a settled place, and so share the medal.
   *
   * Read off the knockouts the board has actually shown, so a medal lands on
   * the same beat as its seat's grey rather than at the head of the cascade
   * that earned it.
   */
  // Groups whose every seat the board has visibly knocked out. A group is
  // written once per move but its seats can go out on different waves, so it is
  // held until the last of them has — a shared place must not be revealed
  // before both seats are visibly gone. Groups from earlier moves are already
  // fully revealed and so pass this untouched.
  const shownKnockouts = holding
    ? game.knockouts.filter((group) => group.every((s) => view?.out.includes(s) ?? false))
    : game.knockouts;
  const settled = tournament && tournament.round === 1 && !tournament.decider
    ? // `placesInRound` reads nothing but the seat count, the knockouts and the
      // phase, so this stands in for the state the board is showing.
      placesInRound({ ...game, knockouts: shownKnockouts, phase: shownEnded ? 'ended' : 'playing' })
    : null;

  /** Which medal this seat wears, as a place, or null for no medal at all. */
  function medalFor(seat: number): number | null {
    if (!tournament) return null;
    if (settled) {
      const place = settled[seat];
      // 0 until the seat's place is locked in, so an untouched board carries no
      // medals at all.
      return place >= 1 && place <= 3 ? place : null;
    }
    // From round 2 on it is the cup's standings, frozen for the whole round.
    const row = frozen.find((s) => s.playerId === game.players[seat].id);
    if (!row || row.gone || row.place < 1 || row.place > 3) return null;
    return row.place;
  }

  /**
   * The result, hung off the overlay rather than off the moment the server
   * calls it — so a win is not announced over the top of the cascade that won
   * it — and then given a beat of its own behind that; see RESULT_BEAT_MS.
   *
   * Only for somebody with a seat. A watcher has not won and has not lost, and
   * either sound would be telling them something untrue about a game that was
   * never theirs; the overlay names the winner, which is all there is to say.
   */
  useEffect(() => {
    if (!showResult || myIndex < 0) return;
    const t = setTimeout(() => play(game.winner === myIndex ? 'win' : 'lose'), RESULT_BEAT_MS);
    return () => clearTimeout(t);
  }, [showResult, myIndex, game.winner]);
  const offline = new Set(roomPlayers.filter((p) => !p.connected).map((p) => p.id));
  // What the board says it is drawing, falling back to the server's grid only
  // for the render before the board's first publish.
  const counts = view?.counts ?? cellCounts(game);
  const current = game.players[shownTurn];
  // The draw is still running, so the board is not anyone's to touch yet.
  //
  // Off `shownTurn`, so the turn arrives with the board rather than ahead of
  // it. That makes `canPlay` land later than it used to, which is strictly
  // safer: `Board` already refused every tap over that window through
  // `settling`, and it calls `settle(false)` and `onSettled` from the same
  // timer, so the board coming free and the turn arriving are one commit.
  const myTurn =
    !shownEnded && !paused && !revealing && shownTurn === myIndex && me?.status === 'active';

  let banner: string;
  if (showResult) {
    banner = game.winner != null ? `${game.players[game.winner].name} wins!` : 'Nobody wins…';
  } else if (ended) {
    // Already decided, but naming the winner now would give away what the
    // board is still in the middle of showing.
    banner = 'Chain reaction…';
  } else if (paused) {
    banner = 'Game paused';
  } else if (revealing) {
    // Naming the starter here would give away the draw before it lands.
    banner = 'Drawing who starts…';
  } else if (premoveSet) {
    // Ahead of the placement wording below, since a square lined up to open on
    // is exactly the case that wording would otherwise swallow. Whose turn it
    // is matters as much as ever — the chips and the page colour are still
    // saying it — so the banner keeps saying it too, and adds what is new.
    banner = `${myTurn ? 'Your turn' : `${current?.name}'s turn`} — premove set, tap it again to cancel`;
  } else if (game.phase === 'placement') {
    banner = myTurn
      ? // The instruction only while it can be followed; see the note below.
        `Your turn${holding ? '' : ' — place your starting circle on any empty square'}`
      : `${current?.name} is placing their starting circle…`;
  } else if (myTurn) {
    // The turn is held on the mover until the board has finished showing their
    // move, so this now covers the window where they have already played and
    // their own chain is still crossing the screen — seconds of it, on a long
    // one. Saying whose turn it is stays right through all of that; telling them
    // to tap does not, since the board is refusing taps for exactly as long.
    banner = `Your turn${holding ? '' : ' — tap one of your circles'}`;
  } else {
    banner = `${current?.name}'s turn`;
  }

  return (
    <div className="game">
      <div className="chips">
        {game.players.map((p, i) => {
          // Greyed the moment they drop, well before the game gives up on
          // them: their circles only turn when the turn reaches them, so
          // until then the chip is the only sign they are gone.
          const away = offline.has(p.id);
          const color = p.status === 'abandoned' || away ? GREY : colorFor(p.color);
          // Held back to the wave that empties their last circle, unlike the
          // greying above: a walkout is not something the board was ever going
          // to show, but a knockout is the whole point of the chain crossing it.
          const out = holding ? (view?.out.includes(i) ?? false) : p.status === 'eliminated';
          const classes = [
            'chip',
            !shownEnded && !paused && !revealing && i === shownTurn && p.status === 'active'
              ? 'current'
              : '',
            out ? 'eliminated' : '',
            p.status === 'abandoned' ? 'abandoned' : '',
            away && p.status !== 'abandoned' ? 'away' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <div key={p.id} className={classes} style={{ borderColor: color.main }}>
              <span className="swatch" style={{ backgroundColor: color.main }} />
              <span className="chip-name">{p.name}</span>
              {/* Between the name and the count: fixed for the whole round while
                  the count and the clock both move, so the still thing sits with
                  the identity and all the movement stays at the trailing edge.
                  During a cup the medal takes the slot outright — the trophy
                  tally is a room record and the cup has its own standings, and
                  two of those on one chip is one too many. */}
              {tournament
                ? (() => {
                    const place = medalFor(i);
                    // Nothing at all where there is no medal: an empty slot held
                    // open on every chip is ~29px of chip that is never used by
                    // most of them, and on a phone that rewraps the row and
                    // pushes the board down for the whole of round 1 — a worse
                    // shift, and a permanent one, than the one it would spare.
                    return place ? (
                      <span className="chip-medal" role="img" aria-label={PLACE_NAMES[place - 1]}>
                        {MEDALS[place - 1]}
                      </span>
                    ) : null;
                  })()
                : (winsAtStart.get(p.id) ?? 0) > 0 && (
                    <span
                      className="chip-wins"
                      role="img"
                      aria-label={`${winsAtStart.get(p.id)} won before this game`}
                    >
                      🏆 {winsAtStart.get(p.id)}
                    </span>
                  )}
              <ChipCount value={counts[i]} />
              {game.clock && (
                <ClockReadout
                  clock={game.clock}
                  seat={i}
                  mine={i === myIndex}
                  revealing={revealing}
                />
              )}
              {/* Last, so it paints over the chip's own contents rather than
                  under them. Absolutely positioned, so it takes no room in the
                  row however many are up at once. */}
              {callouts
                .filter((co) => co.seat === i)
                .map((co) => (
                  <span
                    key={co.id}
                    className="callout"
                    style={{ '--callout': color.main } as React.CSSProperties}
                    aria-hidden="true"
                  >
                    {CALLOUT_TEXT[co.kind]}
                  </span>
                ))}
            </div>
          );
        })}
      </div>

      <div className={`turn-banner${myTurn ? ' mine' : ''}`}>
        <span className="banner-pill">{banner}</span>
      </div>

      <div className="board-wrap">
        <Board
          game={game}
          moveEvent={moveEvent}
          heldUntil={heldUntil}
          myIndex={myIndex}
          canPlay={!!myTurn}
          onCell={onMove}
          onSettled={onSettled}
          onView={setView}
          onPremove={setPremoveSet}
          onCallout={showCallout}
        />

        {reveal && !ended && (
          <StartReveal
            game={game}
            myIndex={myIndex}
            spin={reveal.spin}
            onDone={onRevealDone}
          />
        )}

        {paused && !ended && (
          <div className="overlay page" role="dialog" aria-modal="true">
            <div className="overlay-card">
              <h3>Game paused</h3>
              {pauses.map((p) => (
                <div key={p.playerId} className="pause-row">
                  <span className="pause-wait">
                    <span>
                      Waiting for <strong>{p.playerName}</strong> to reconnect…
                    </span>
                    <Countdown remaining={p.remaining} />
                  </span>
                  {isHost && (
                    <button className="btn tiny danger" onClick={() => onKick(p.playerId)}>
                      Kick now
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Between rounds the card covers the whole window, the same way the
            cup's end does: until the next board is dealt the result is the only
            thing there is to look at, so the chips and their fresh medals go
            under the dim with everything else. That dim covers the top row's
            Leave, so the card carries its own — nobody is held in a cup for a
            countdown they have decided not to wait out. */}
        {showResult && tournament && !tournament.finished && (
          <div className="overlay page" role="dialog" aria-modal="true">
            <div className="overlay-card">
              {/* A decider is always the board still to come, never the one
                  behind this card: once one has been played the cup is over and
                  the final card is what is up. */}
              <h3>
                {tournament.decider
                  ? 'Decider next'
                  : `Round ${tournament.round} / ${tournament.rounds}`}
              </h3>
              <p className="win-total">
                {game.winner != null
                  ? `${game.players[game.winner].name} takes the round`
                  : 'Nobody wins…'}
              </p>
              <Leaderboard standings={tournament.standings} />
              {/* Level at the top with the last round played: sudden death for
                  the cup, between the tied leaders and nobody else. */}
              {tournament.decider && (
                <p className="win-total">Level at the top — the leaders play for the cup.</p>
              )}
              {tournament.nextIn !== null && (
                <p className="next-round">
                  <span>{tournament.decider ? 'Decider in' : 'Next round in'}</span>
                  <Countdown remaining={tournament.nextIn} since={nextInAt} />
                </p>
              )}
              {/* The host's skip, not the host's permission: the countdown deals
                  the next board on its own, so a cup never stalls on somebody
                  who has walked away. */}
              {isHost && tournament.nextIn !== null && (
                <button className="btn primary" onClick={onNextRound}>
                  Start now
                </button>
              )}
              <button className="btn subtle" onClick={onLeave}>
                Leave
              </button>
            </div>
          </div>
        )}

        {/* The cup's end, on the same full-window card a single game ends on,
            with the lobby rather than a countdown behind it: it is an ending,
            and it reads as one. */}
        {showResult && tournament && tournament.finished && (
          <div className="overlay page" role="dialog" aria-modal="true">
            <div className="overlay-card">
              {(() => {
                const champions = tournament.standings.filter((s) =>
                  tournament.championIds.includes(s.playerId),
                );
                if (!champions.length) return <h3>Tournament over</h3>;
                const mine = tournament.championIds.includes(playerId);
                return (
                  <h3>
                    {mine
                      ? 'You win the tournament! 🎉'
                      : `${champions.map((c) => c.name).join(' & ')} ${
                          champions.length > 1 ? 'share' : 'wins'
                        } the tournament!`}
                  </h3>
                );
              })()}
              <Leaderboard standings={tournament.standings} />
              {tournament.championIds.length === 1 &&
                (() => {
                  // The live figure, not the snapshot: one trophy for the whole
                  // cup, and this is the one place it is meant to be seen.
                  const total = roomPlayers.find(
                    (p) => p.id === tournament.championIds[0],
                  )?.wins;
                  return total ? (
                    <p className="win-total">
                      🏆 {total} {total === 1 ? 'win' : 'wins'} in this room
                    </p>
                  ) : null;
                })()}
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

        {showResult && !tournament && (
          <div className="overlay page" role="dialog" aria-modal="true">
            <div className="overlay-card">
              {game.winner != null ? (
                <h3>
                  {game.winner === myIndex ? 'You win! 🎉' : `${game.players[game.winner].name} wins!`}
                </h3>
              ) : (
                <h3>Game over</h3>
              )}
              {game.winner != null &&
                (() => {
                  // The live figure, not the snapshot: this is the one place the
                  // increment is meant to be seen, and the overlay is already
                  // held back until the board has finished showing how it was
                  // earned. "In this room" is what stops a 1 reading as a broken
                  // lifetime stat.
                  const total = roomPlayers.find(
                    (p) => p.id === game.players[game.winner!].id,
                  )?.wins;
                  return total ? (
                    <p className="win-total">
                      🏆 {total} {total === 1 ? 'win' : 'wins'} in this room
                    </p>
                  ) : null;
                })()}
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
