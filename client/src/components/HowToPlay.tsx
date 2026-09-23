import { useEffect, useRef } from 'react';
import { POWER_UPS } from '../../../shared/powerups';
import MiniBoard, { cell, e, lined, type MiniFrame } from './MiniBoard';
import PowerUpIcon from './PowerUpIcon';

// Player 0 is coral, player 1 is sky — matching the seat colours in colors.ts.
const YOU = 0;
const RIVAL = 1;

// Frames live at module scope so their identity stays stable across renders,
// which keeps MiniBoard's interval from restarting on every paint.

// Off the middle on purpose: the middle square is the one opening the rules
// refuse, and the sentence beside this frame says so. A circle landing dead
// centre here would show the reader the very thing they are being told not to do.
const PLACE: MiniFrame[] = [
  [
    [e, e, e],
    [e, e, e],
    [e, e, e],
  ],
  [
    [e, cell(YOU, 3), e],
    [e, e, e],
    [e, e, e],
  ],
];

const ADD_DOT: MiniFrame[] = [
  [
    [e, e, e],
    [e, cell(YOU, 3), e],
    [e, e, e],
  ],
  [
    [e, e, e],
    [e, cell(YOU, 4), e],
    [e, e, e],
  ],
];

const EXPLODE: MiniFrame[] = [
  [
    [e, e, e],
    [e, cell(YOU, 4), e],
    [e, e, e],
  ],
  [
    [e, cell(YOU, 1), e],
    [cell(YOU, 1), e, cell(YOU, 1)],
    [e, cell(YOU, 1), e],
  ],
];

// The rival keeps a circle in the corner throughout: without it they would be
// wiped out by the first blast, the game would already be won, and the chain
// would stop there rather than carrying on.
const CHAIN: MiniFrame[] = [
  [
    [e, e, e],
    [e, cell(YOU, 4), cell(RIVAL, 3)],
    [cell(RIVAL, 1), e, e],
  ],
  // The blast captures the rival circle, which tips it to 4 dots.
  [
    [e, cell(YOU, 1), e],
    [cell(YOU, 1), e, cell(YOU, 4)],
    [cell(RIVAL, 1), cell(YOU, 1), e],
  ],
  // So it explodes in turn, and the reaction carries on.
  [
    [e, cell(YOU, 1), cell(YOU, 1)],
    [cell(YOU, 1), cell(YOU, 1), e],
    [cell(RIVAL, 1), cell(YOU, 1), cell(YOU, 1)],
  ],
];

// Two circles going off together, both reaching the middle one. It is on three,
// so the pair of dots carries it past four — and it goes off twice over, which
// is why every one of its neighbours ends on two rather than one.
const DOUBLE: MiniFrame[] = [
  [
    [e, cell(YOU, 4), e],
    [cell(YOU, 4), cell(YOU, 3), e],
    [e, e, cell(RIVAL, 1)],
  ],
  // Both blasts land on the middle circle. It shows four, holding five.
  [
    [cell(YOU, 2), e, cell(YOU, 1)],
    [e, cell(YOU, 4), e],
    [cell(YOU, 1), e, cell(RIVAL, 1)],
  ],
  // So it throws two dots each way instead of one.
  [
    [cell(YOU, 2), cell(YOU, 2), cell(YOU, 1)],
    [cell(YOU, 2), e, cell(YOU, 2)],
    [cell(YOU, 1), cell(YOU, 2), cell(RIVAL, 1)],
  ],
];

// A single legal blast: the four-dot circle bursts, and the two rival circles
// it reaches are both captured, leaving them with nothing on the board.
const WIN: MiniFrame[] = [
  [
    [e, cell(RIVAL, 1), e],
    [e, cell(YOU, 4), cell(RIVAL, 1)],
    [cell(YOU, 1), e, e],
  ],
  [
    [e, cell(YOU, 2), e],
    [cell(YOU, 1), e, cell(YOU, 2)],
    [cell(YOU, 1), cell(YOU, 1), e],
  ],
];

// The rival is left alone across both frames: it is their turn, and the whole
// point is that nothing on the board has to change for you to pick your square.
// The ring comes last rather than first, so that the frame a reader who has
// asked for less motion is left looking at is the one with the mark in it.
const PREMOVE: MiniFrame[] = [
  [
    [e, e, e],
    [cell(YOU, 2), e, cell(RIVAL, 2)],
    [e, e, e],
  ],
  [
    [e, e, e],
    [lined(YOU, 2), e, cell(RIVAL, 2)],
    [e, e, e],
  ],
];

interface Step {
  title: string;
  body: string;
  frames: MiniFrame[];
  label: string;
}

const STEPS: Step[] = [
  {
    title: 'Claim your square',
    body: 'On your first turn, tap any empty square that isn’t too close to another player’s. The middle of the board is out. You get a circle with three dots in your colour.',
    frames: PLACE,
    label: 'An empty board, then a three-dot circle appearing on it',
  },
  {
    title: 'Add a dot',
    body: 'After that, every turn you tap one of your own circles to add a dot to it. You can never tap someone else’s.',
    frames: ADD_DOT,
    label: 'A three-dot circle gaining a fourth dot',
  },
  {
    title: 'Four dots explode',
    body: 'A circle that reaches four dots bursts, throwing one dot into each square above, below, left and right.',
    frames: EXPLODE,
    label: 'A four-dot circle bursting into its four neighbours',
  },
  {
    title: 'Blasts capture — and chain',
    body: 'Any circle hit by a blast turns your colour and gains a dot. If that pushes it to four, it explodes too, and the reaction keeps going.',
    frames: CHAIN,
    label: 'An explosion capturing a rival circle, which then explodes in turn',
  },
  {
    title: 'Struck twice, bursts twice',
    body: 'Blasts reaching the same circle at the same moment all land. One already on three is carried past four — it still shows four, but it goes off twice over, throwing two dots into every neighbour instead of one. That’s what turns a long chain into a runaway one.',
    frames: DOUBLE,
    label: 'A circle struck from two sides at once, which then bursts twice into every neighbour',
  },
  {
    title: 'Last one standing wins',
    body: 'Lose every circle and you’re out — and if the room is playing to a clock, so is anyone whose time runs out. Take the whole board and you win.',
    frames: WIN,
    label: 'A bursting circle capturing the last two rival circles on the board',
  },
  {
    title: 'Line up your next move',
    body: 'While you’re waiting, tap one of your own circles — or any empty square, if you haven’t opened yet — to line your next move up. It plays itself as soon as your turn comes round. Tap it again to cancel, and if that square is taken before you get there, the plan is dropped.',
    frames: PREMOVE,
    label: 'A circle gaining a dashed ring, marking it as the move lined up for the next turn',
  },
];

export default function HowToPlay({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="how-to-play-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <h2 id="how-to-play-title">How to play</h2>
          <button ref={closeRef} className="modal-close" onClick={onClose} aria-label="Close">
            {/* Drawn rather than the × glyph, whose font metrics leave it sitting
                low in the circle. A symmetric path centres exactly. */}
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path
                d="M7 7 L17 17 M17 7 L7 17"
                stroke="currentColor"
                strokeWidth="2.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className="modal-body">
          {STEPS.map((step, i) => (
            <section key={step.title} className="rule">
              <MiniBoard frames={step.frames} label={step.label} />
              <div className="rule-text">
                <h3>
                  <span className="rule-num">{i + 1}</span>
                  {step.title}
                </h3>
                <p>{step.body}</p>
              </div>
            </section>
          ))}

          {/* Outside the numbered rules, since it is not one: it is a mode the
              host turns on, and it has no MiniBoard of its own. Always here
              rather than shown only to a room that is playing it — this modal
              opens from the home screen, where there is no room to ask.
              The icons are the very component the board draws, so what is
              learned here is what a player will be looking for on it. */}
          <section className="rule power-legend">
            <div className="rule-text">
              <h3>Chaos mode</h3>
              <p>
                If the host turns it on, power-ups drop onto empty squares as the game runs. Take
                the square, by blast or by chain, and it goes off there and then, bending the rest
                of your cascade. Tap one on the board to see what it does.
              </p>
              <ul>
                {POWER_UPS.map((p) => (
                  <li key={p.kind}>
                    <span className="power-legend-icon">
                      <PowerUpIcon kind={p.kind} />
                    </span>
                    <span className="power-legend-text">
                      <strong>{p.label}</strong>
                      {p.blurb}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          {/* A mode too, and like chaos mode always here rather than shown only
              to a room playing it — there may be no room to ask. */}
          <section className="rule">
            <div className="rule-text">
              <h3>Teams</h3>
              <p>
                If the host turns on Teams, everyone who picks the same colour plays as one side.
                A team owns its circles together: on your turn you can tap any circle of your
                colour, including ones your partner put down. Turns go team by team, and each
                team&rsquo;s turn passes to its next member in rotation, so every team gets the
                same number of moves whatever its size.
              </p>
              <p>
                Every team places the same number of openings — as many as the biggest team has
                players — so a solo player facing a pair places twice. Openings still have to be
                three steps apart, teammates included. If a player drops out, their partner carries
                on and takes all of the team&rsquo;s turns. With a clock on there is one per team,
                and running out of time knocks out the whole team.
              </p>
            </div>
          </section>
        </div>

        <button className="btn primary" onClick={onClose}>
          Got it
        </button>
      </div>
    </div>
  );
}
