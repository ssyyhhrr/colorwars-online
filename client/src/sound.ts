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
 * The files, served straight out of client/public. WAV throughout: it is the one
 * format every browser decodes — Ogg Vorbis, notably, is silent on Safari — and
 * a short percussive sound survives being resampled better without an encoder's
 * padding on the front of it, which matters for the capture sound in particular.
 * Any other format the browser can decode will do; change the extension here.
 */
const FILES = {
  /** A dot going down — every move, whoever played it. */
  move: "/sounds/move.wav",
  /** One wave of a chain reaction landing. Pitched; see `captureVoices`. */
  capture: "/sounds/capture.wav",
  /**
   * A power-up going off mid-chain, in chaos mode. One sound for all six: they
   * share a beat and the screen is already saying which of them it was, and six
   * near-identical thuds would be six files to balance for no information at
   * all. Played pitched down for a fresh drop landing at the end of a move,
   * which is the same event running the other way.
   */
  power: "/sounds/power.wav",
  /** The board becoming yours. */
  turn: "/sounds/turn.wav",
  /** A clock reaching zero. */
  timeout: "/sounds/timeout.wav",
  /** Somebody new in the lobby beside you. */
  join: "/sounds/join.wav",
  /** Somebody gone from the room, whether it is waiting or playing. */
  leave: "/sounds/leave.wav",
  /** The game held up while a player who dropped is given a minute to return. */
  pause: "/sounds/pause.wav",
  /** Your own clock down to its last ten seconds. */
  hurry: "/sounds/hurry.wav",
  /** The game decided, and it went your way. */
  win: "/sounds/win.wav",
  /** The game decided, and it did not. */
  lose: "/sounds/lose.wav",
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
  // A stack of three rather than one note now, but their shares add to exactly
  // one, so this is still the level of a single sound. See `captureVoices`.
  capture: 0.55,
  // Louder than a wave: it is the beat the whole board stops for, and it lands
  // on its own rather than in a run.
  power: 0.6,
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
 * The least time between two capture sounds: a floor under the board's own
 * pacing, so that a chain can never arrive as a single click however fast it is
 * shown. A wave takes several times this at present — the board paces every
 * player the same way, reduced motion included — so nothing is currently held
 * apart by it. It is here so the climb cannot quietly stop being a run of notes
 * if that ever changes.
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
 * A seat going out, as a pitch for `lose`. No file of its own: the losing sound
 * played well down is recognisably the going-out sound without being the
 * game-over one — the same trick as `play('power', 0.72)` for a drop landing,
 * which is that beat's own event running the other way.
 *
 * Table news rather than private, like the capture sound: everybody watching a
 * chain hears the knockout it lands. Suppressed on the beat that decides the
 * game, where `win`/`lose` follows RESULT_BEAT_MS later and says it louder.
 */
export const KO_RATE = 0.75;

/**
 * The capture sound goes up a step for every wave the chain has already been
 * through, so a reaction crossing the board is heard climbing as well as watched
 * spreading. A chain here has no length limit, though, and a climb that simply
 * went up would be a squeak by the deep end of a long one: resampling raises
 * pitch by playing the file faster, so far enough up there is nothing left of a
 * short sound but a click.
 *
 * So it climbs as a Shepard tone. A wave is not one sound but a stack of them an
 * octave apart, under a fixed loudness curve — silent at the bottom, silent at
 * the top, everything in the middle. Each wave slides the whole stack up by
 * SHEPARD_STEP semitones. The voice climbing off the top fades out as it goes
 * and a new one fades in underneath to take its place, so after a full octave of
 * sliding the stack is back exactly where it began, note for note, with nothing
 * audible having happened at the join.
 *
 * Every wave is heard above the one before it, however long the reaction runs,
 * and it never arrives anywhere: nothing is played more than SHEPARD_VOICES/2
 * octaves from the file as recorded, and the wave that opens a chain is the file
 * itself — the stack is phased so its loudest voice sits at the recorded pitch
 * on wave zero.
 */
const SHEPARD_VOICES = 3;
const SHEPARD_STEP = 2;

/** One copy of the capture sound within the stack. */
export interface Voice {
  /** 1 is the file as recorded; 2 is an octave up and twice as fast. */
  rate: number;
  /** Its share of the sound. A stack's shares always add to exactly 1. */
  gain: number;
}

/** The stack to play for the nth wave of a chain, n from 0. */
export function captureVoices(wave: number): Voice[] {
  // How far the stack has slid within its octave, 0 to 1 and then round again.
  // The half turn is what puts the loudest voice at the recorded pitch on the
  // wave that opens a chain, rather than midway between two octaves of it.
  const slid = (0.5 + (wave * SHEPARD_STEP) / 12) % 1;
  const voices: Voice[] = [];
  for (let k = 0; k < SHEPARD_VOICES; k++) {
    const octave = slid + k;
    // A raised cosine across the whole stack. Chosen over the usual bell because
    // these shares sum to the same number wherever the slide has got to, so the
    // sound neither swells nor thins as it climbs — only the pitch moves.
    const share = 0.5 * (1 - Math.cos((2 * Math.PI * octave) / SHEPARD_VOICES));
    voices.push({
      rate: 2 ** (octave - SHEPARD_VOICES / 2),
      gain: (share * 2) / SHEPARD_VOICES,
    });
  }
  return voices;
}

const MUTE_KEY = "colorwars-muted";
const VOLUME_KEY = "colorwars-volume";

function storedMute(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

/** The level to come back to when unmuted; never 0, or unmuting would be silent. */
function storedVolume(): number {
  try {
    const raw = Number(localStorage.getItem(VOLUME_KEY));
    // A missing, unparseable or out-of-range value means max — which is exactly
    // what every player heard before there was a slider.
    return raw > 0 && raw <= 1 ? raw : 1;
  } catch {
    return 1;
  }
}

let muted = storedMute();
let level = storedVolume();

/**
 * What the master gain should be sitting at. Squared rather than straight:
 * Web Audio gain is linear amplitude and hearing is not, so on a straight
 * mapping the useful range bunches into the left third of the track. Squared
 * puts a genuine half-volume at mid-track. Never above 1 — the limiter below
 * and the per-sound levels in LEVEL were balanced assuming that ceiling.
 */
function gain(): number {
  return muted ? 0 : level * level;
}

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
  // Typed as optional because neither is guaranteed, whatever lib.dom says.
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  master = ctx.createGain();
  master.gain.value = gain();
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
if (typeof window !== "undefined") {
  const wake = () => {
    if (ctx?.state === "suspended") void ctx.resume();
  };
  window.addEventListener("pointerdown", wake);
  window.addEventListener("keydown", wake);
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

/** @param share what fraction of the sound's own level this one is worth. */
function emit(name: Sound, rate: number, share: number): void {
  if (muted) return;
  const ac = audio();
  if (!ac) return;
  if (ac.state === "suspended") void ac.resume();
  void buffer(name, ac).then((buf) => {
    // Checked again on the way out: loading is not instant, and the sound may
    // have been turned off in the meantime.
    if (!buf || muted || !ctx || !master) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    // Named for what it is rather than `level`, which up here is the player's
    // own setting.
    const voice = ctx.createGain();
    voice.gain.value = LEVEL[name] * share;
    src.connect(voice).connect(master);
    src.start();
  });
}

/**
 * @param rate 1 is the file as recorded; 2 is an octave up and twice as fast.
 */
export function play(name: Sound, rate = 1): void {
  emit(name, rate, 1);
}

/**
 * One wave of a chain landing, a step above the wave before it. Several sounds
 * rather than one; see `captureVoices`. They all wait on the same cached buffer
 * and so are started within one turn of the event loop, which is inside a single
 * render quantum — the stack arrives as one note, not as a flam.
 */
export function playCapture(wave: number): void {
  for (const v of captureVoices(wave)) {
    // At the join of the cycle a voice has faded to nothing. No sense handing
    // the mixer silence to add up.
    if (v.gain > 0.001) emit("capture", v.rate, v.gain);
  }
}

export function isMuted(): boolean {
  return muted;
}

export function setMuted(next: boolean): void {
  muted = next;
  try {
    localStorage.setItem(MUTE_KEY, next ? "1" : "0");
  } catch {
    // A browser refusing storage is no reason to refuse the setting itself;
    // it just will not be remembered past this page.
  }
  // `play` already refuses while muted, so this is only for whatever is
  // mid-flight — a long cascade cut off by the button rather than by its end.
  if (ctx && master) master.gain.setTargetAtTime(gain(), ctx.currentTime, 0.015);
}

/** The level the slider should sit at when it is not showing mute. */
export function getVolume(): number {
  return level;
}

/**
 * Move the slider. Zero is mute rather than a level of its own: `level` is left
 * where it was so that clicking the icon afterwards comes back to it, which a
 * single stored number could not do — a player muted at reload would have
 * nothing to return to.
 */
export function setVolume(next: number): void {
  const want = Math.min(1, Math.max(0, next));
  if (want <= 0) {
    setMuted(true);
    return;
  }
  level = want;
  try {
    localStorage.setItem(VOLUME_KEY, String(want));
  } catch {
    // A browser refusing storage is no reason to refuse the setting itself;
    // it just will not be remembered past this page.
  }
  // Dragging off zero is an unmute: `setMuted` clears the flag, writes its key
  // and ramps to the new level, which is everything wanted here. Only called
  // when the flag is actually set, so a drag between two audible levels is not
  // writing that key on every step of the way across.
  if (muted) {
    setMuted(false);
    return;
  }
  // The same time constant the mute ramp uses, and for the same reason: it is
  // what keeps a drag from zippering.
  if (ctx && master) master.gain.setTargetAtTime(gain(), ctx.currentTime, 0.015);
}
