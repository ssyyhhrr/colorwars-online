/**
 * The game's noises.
 *
 * Played through Web Audio rather than <audio> elements for two reasons: one
 * sound has to change pitch, which is done by resampling a single file rather
 * than by shipping one file per step of a chain; and several can be in the air
 * at once, which a single element cannot do.
 *
 * Everything here is best effort. A file that is missing, unreadable or in a
 * format the browser will not decode leaves that one sound silent and the game
 * otherwise untouched — the sounds are not carrying any information the screen
 * is not already showing.
 */

/**
 * The files, served straight out of client/public. Any format the browser can
 * decode will do: WAV because that is what the sources these were picked from
 * hand out, and because a short percussive sound survives being resampled
 * better without an encoder's padding on the front of it.
 */
const FILES = {
  /** A dot going down — every move, whoever played it. */
  move: '/sounds/move.wav',
  /** One wave of a chain reaction landing. Pitched; see `captureRate`. */
  capture: '/sounds/capture.wav',
  /** The board becoming yours. */
  turn: '/sounds/turn.wav',
  /** A clock reaching zero. */
  timeout: '/sounds/timeout.wav',
  /** Somebody new in the lobby beside you. */
  join: '/sounds/join.wav',
  /** Somebody gone from the room, whether it is waiting or playing. */
  leave: '/sounds/leave.wav',
  /** The game held up while a player who dropped is given a minute to return. */
  pause: '/sounds/pause.wav',
  /** Your own clock down to its last ten seconds. */
  hurry: '/sounds/hurry.wav',
  /** The game decided, and it went your way. */
  win: '/sounds/win.wav',
  /** The game decided, and it did not. */
  lose: '/sounds/lose.wav',
} as const;

export type Sound = keyof typeof FILES;

/**
 * Playback level per sound, so they can be balanced against one another here
 * instead of by re-editing the files. Well under 1 across the board: a
 * long chain can put several captures in the air at once, and Web Audio sums
 * them without asking whether the result still fits.
 */
const LEVEL: Record<Sound, number> = {
  move: 0.5,
  capture: 0.55,
  turn: 0.45,
  timeout: 0.6,
  join: 0.5,
  leave: 0.5,
  pause: 0.55,
  // Said once and not repeated, so it has to land the first time.
  hurry: 0.6,
  // The last thing anyone hears, and the only one nothing is competing with.
  win: 0.65,
  lose: 0.6,
};

/**
 * The least time between two capture sounds. The board's own pacing is far
 * wider than this, so it only ever bites under reduced motion — where the
 * cascade is collapsed to almost nothing and the whole chain would otherwise
 * arrive as one click. The climb is worth hearing either way, so it is spread
 * back out to something a run of notes can be made of.
 */
export const CAPTURE_GAP_MS = 110;

/**
 * How long the result waits behind the overlay announcing it. Whatever decided
 * the game — the last move of a cascade, a clock running out, somebody walking
 * off the board — has its own sound landing at much the same moment, and this
 * is the conclusion drawn from that rather than part of it. Long enough to read
 * as an answer to what just happened, short enough not to feel withheld.
 */
export const RESULT_BEAT_MS = 400;

/**
 * How far the capture sound climbs over a chain, in semitones, and how quickly
 * it gets there — half the climb is spent by the third wave, and the rest is
 * approached without ever being reached.
 *
 * Written as a curve rather than a fixed step per wave because a chain here has
 * no length limit. A fixed step either runs out of ladder and flattens off part
 * way through a long cascade, or carries on into a squeak: resampling raises
 * pitch by playing the file faster, so far enough up there is nothing left of a
 * short sound but a click. This way every wave is audibly above the one before
 * it however long the reaction runs, and none of them is ever more than a
 * fourteenth above the first.
 */
const CLIMB_SEMITONES = 14;
const CLIMB_HALF_LIFE = 3;

/** What to play the capture sound at for the nth wave of a chain, n from 0. */
export function captureRate(wave: number): number {
  const semitones = CLIMB_SEMITONES * (1 - 0.5 ** (wave / CLIMB_HALF_LIFE));
  return 2 ** (semitones / 12);
}

const MUTE_KEY = 'colorwars-muted';

function storedMute(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

let muted = storedMute();
let ctx: AudioContext | null = null;
let master: GainNode | null = null;
/** Decoded once each and kept; the promise is the cache, so is the failure. */
const buffers = new Map<Sound, Promise<AudioBuffer | null>>();

/**
 * The context, made on demand. Browsers hand back a suspended one until the
 * page has been interacted with, which is fine — fetching and decoding work
 * regardless, and by the time anything wants playing the player has clicked
 * their way into a room.
 */
function audio(): AudioContext | null {
  if (ctx) return ctx;
  // Safari carried it under the old name for years, and still answers to it.
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  master = ctx.createGain();
  master.gain.value = muted ? 0 : 1;
  // A gentle ceiling between the mixer and the speakers. Deep in a chain the
  // waves come close enough together to overlap, and whatever files end up here
  // may well be louder than the ones that came with it — this is what keeps the
  // sum of them from arriving at the output already clipped. Set high and slack
  // enough that a single sound passes through it untouched.
  const limit = ctx.createDynamicsCompressor();
  limit.threshold.value = -6;
  limit.knee.value = 6;
  limit.ratio.value = 4;
  limit.attack.value = 0.002;
  limit.release.value = 0.2;
  master.connect(limit).connect(ctx.destination);
  return ctx;
}

// Somebody watching a game they arrived at by link may not have touched the
// page at all, so their context is still suspended when the first move lands.
// The next thing they do — anything at all — is taken as leave to make noise.
if (typeof window !== 'undefined') {
  const wake = () => {
    if (ctx?.state === 'suspended') void ctx.resume();
  };
  window.addEventListener('pointerdown', wake);
  window.addEventListener('keydown', wake);
}

async function load(name: Sound, ac: AudioContext): Promise<AudioBuffer | null> {
  try {
    const res = await fetch(FILES[name]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await ac.decodeAudioData(await res.arrayBuffer());
  } catch (err) {
    // Once per sound, since the rejected promise is what gets cached. The
    // server answers anything it cannot find with the app's own index.html,
    // so a missing file arrives here as a decoding failure rather than a 404.
    console.warn(`[sound] ${FILES[name]} could not be loaded — that sound will be silent`, err);
    return null;
  }
}

function buffer(name: Sound, ac: AudioContext): Promise<AudioBuffer | null> {
  let held = buffers.get(name);
  if (!held) {
    held = load(name, ac);
    buffers.set(name, held);
  }
  return held;
}

/**
 * Fetch and decode them all ahead of time. Worth doing on the way into a game:
 * the first play of a sound otherwise waits on the network, and the first thing
 * anyone hears would land late.
 */
export function preload(): void {
  const ac = audio();
  if (!ac) return;
  for (const name of Object.keys(FILES) as Sound[]) void buffer(name, ac);
}

/**
 * @param rate 1 is the file as recorded; 2 is an octave up and twice as fast.
 */
export function play(name: Sound, rate = 1): void {
  if (muted) return;
  const ac = audio();
  if (!ac) return;
  if (ac.state === 'suspended') void ac.resume();
  void buffer(name, ac).then((buf) => {
    // Checked again on the way out: loading is not instant, and the sound may
    // have been turned off in the meantime.
    if (!buf || muted || !ctx || !master) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const level = ctx.createGain();
    level.gain.value = LEVEL[name];
    src.connect(level).connect(master);
    src.start();
  });
}

export function isMuted(): boolean {
  return muted;
}

export function setMuted(next: boolean): void {
  muted = next;
  try {
    localStorage.setItem(MUTE_KEY, next ? '1' : '0');
  } catch {
    // A browser refusing storage is no reason to refuse the setting itself;
    // it just will not be remembered past this page.
  }
  // `play` already refuses while muted, so this is only for whatever is
  // mid-flight — a long cascade cut off by the button rather than by its end.
  if (ctx && master) master.gain.setTargetAtTime(next ? 0 : 1, ctx.currentTime, 0.015);
}
