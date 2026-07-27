# Sounds

Ten one-shots, loaded by [`client/src/sound.ts`](../../src/sound.ts) and played
through Web Audio. The `FILES` table at the top of that file is the contract:
drop a replacement in under the same name and nothing else needs touching, or
point the table at a different name or format — anything the browser can decode
will do. Ogg Vorbis is the one common format Safari will not decode, and a file
that will not load leaves that sound silent and the game otherwise unchanged.

| File              | Plays when                                          |
| ----------------- | --------------------------------------------------- |
| `move.wav`        | **you** play a move, as the dot goes down — yours only, including one a premove played for you. Somebody else's move is heard through the capture sound if it sets anything off |
| `pepSound2.ogg`   | each wave of a chain reaction lands — **pitched, see below** |
| `turn.wav`     | the board becomes yours, once the move before it has finished |
| `hurry.wav`    | **your own** chess clock drops under ten seconds, the moment the readout turns red. Once per game, not once per turn — an increment that lifts you back over ten seconds arms it again. Never for somebody else's clock |
| `timeout.wav`  | somebody's **chess clock** reaches zero, in a timed room. Nothing to do with the reconnect grace below — an untimed room never plays this at all |
| `join.wav`     | somebody new turns up in the lobby beside you. Not heard by the person arriving, who has just walked into a room full of people rather than watched them all walk in |
| `leave.wav`    | somebody is gone from the room for good, waiting or playing — walked out, or dropped and never came back. Not while a seat is merely being held: a host who has gone quiet is being waited for rather than written off |
| `pause.wav`    | a player drops mid-game and the 60s reconnect grace starts, stopping play for everyone. If they never return, `leave.wav` follows when the minute is up; if they do, the overlay simply goes |
| `win.wav`      | the game is decided and you took it                    |
| `lose.wav`     | the game is decided and you did not. Watchers hear neither — they have not won and have not lost |

**The `.wav` files here are placeholders**, synthesised so the game is not
silent before real ones are chosen. They are meant to be replaced. Deleting one
without putting anything in its place is also fine: a file that will not load
leaves that one sound silent and the game otherwise unchanged. `capture.wav` is
the placeholder the capture sound used before `pepSound2.ogg`, kept only for
comparison — nothing loads it, and it can go.

## Picking a replacement for the capture sound

This is the one that climbs, and it does not climb by simply going up. Each wave
of a chain is played as a **Shepard tone**: three copies of the file an octave
apart, under a fixed loudness curve that is silent at the bottom and the top and
loudest in the middle. Every wave slides the stack up two semitones, the voice
going off the top fades out, and a new one fades in underneath — so after six
waves the stack is back where it started, note for note, having sounded like it
rose the whole way. See `captureVoices` in `sound.ts`.

What that buys is a chain of any length that is heard climbing at every wave and
never runs out of ladder, which the old fixed climb could not do: a cascade here
has no length limit, and playing a file ever faster ends in a click. What it
costs is that the file is now heard at up to 1.5 octaves either side of its
recorded pitch, so it wants to be:

- **percussive, with a clean transient**: a ping, blip or pluck. Anything with a
  reverb tail turns to a chirp on the way up and a smear on the way down.
- **short**: 100–250ms is ideal. The bottom voice plays as slowly as 0.35×, so a
  550ms file has a two-second tail down there — quiet, since that is the silent
  end of the curve, but it is still in the air when the next wave lands.
- **mid-range rather than bright**: it goes down as well as up now, so something
  already thin has nothing left at the bottom of the stack.

The wave that opens a chain is the file at its own pitch, so that is what it
sounds like when you audition it alone.

The other nine are played as recorded and can be whatever suits, but a few
things are worth keeping in mind:

- `move.wav` is heard far more than anything else — every turn you take, all
  game. Something short and unobtrusive wears much better than something with
  character.
- `join.wav` and `leave.wav` are the same event in opposite directions, and read
  far better as an inversion of one another than as two unrelated blips. Pick
  them together.
- `pause.wav` wants to sound like a wait rather than a verdict — nothing has
  been decided when it plays, and about half the time the player walks straight
  back in. Something level works better here than something that falls.
- `hurry.wav` lands while you are mid-thought, on the one turn you can least
  afford to be startled out of. It has to be recognisable without being alarming
  — a ticking clock rather than a klaxon — and it should not sound like
  `timeout.wav`, which is the thing it is warning you about.
- `win.wav` and `lose.wav` are the two that can afford some length. Nothing is
  competing with them, and the overlay they land under stays up until somebody
  clicks it.

## Where to get them, free and without attribution

- **[kenney.nl/assets](https://kenney.nl/assets)** — CC0, made for games, and
  each pack is internally consistent, so ten files drawn from one of them
  sound like a set rather than ten separate decisions. *Interface Sounds*,
  *UI Audio* and *Impact Sounds* between them cover everything in the table.
- **[jfxr.frozenfractal.com](https://jfxr.frozenfractal.com/)** (or
  [Bfxr](https://www.bfxr.net/), [ChipTone](https://sfbgames.itch.io/chiptone))
  — generators rather than libraries. Output is yours outright, and you can tune
  the capture blip against the pitch climb directly.
- **[pixabay.com/sound-effects](https://pixabay.com/sound-effects/)** — Pixabay
  Content License: free for commercial use, no attribution required.
- **[mixkit.co/free-sound-effects](https://mixkit.co/free-sound-effects/)** —
  free under the Mixkit license, no attribution, no account.
- **[opengameart.org](https://opengameart.org/)** — filter licence to CC0.
- **[sonniss.com/gameaudiogdc](https://sonniss.com/gameaudiogdc)** — the annual
  GDC bundle, hundreds of gigabytes, royalty-free with no attribution. Overkill,
  but excellent if you want to dig.
- **[freesound.org](https://freesound.org/)** — vast, but licences are per-file.
  Filter to **Creative Commons 0** or attribution is required.

Zapsplat and similar "free with an account" sites mostly require credit unless
you pay, so they are not on this list.
