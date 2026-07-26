# Sounds

Ten one-shots, loaded by [`client/src/sound.ts`](../../src/sound.ts) and played
through Web Audio. The filenames are the contract — drop a replacement in under
the same name and nothing else needs touching. To use a different format, change
the extension in the `FILES` table at the top of that file; anything the browser
can decode will do.

| File           | Plays when                                             |
| -------------- | ------------------------------------------------------ |
| `move.wav`     | **you** play a move, as the dot goes down — yours only, including one a premove played for you. Somebody else's move is heard through `capture.wav` if it sets anything off |
| `capture.wav`  | each wave of a chain reaction lands — **pitched, see below** |
| `turn.wav`     | the board becomes yours, once the move before it has finished |
| `hurry.wav`    | **your own** chess clock drops under ten seconds, the moment the readout turns red. Once per game, not once per turn — an increment that lifts you back over ten seconds arms it again. Never for somebody else's clock |
| `timeout.wav`  | somebody's **chess clock** reaches zero, in a timed room. Nothing to do with the reconnect grace below — an untimed room never plays this at all |
| `join.wav`     | somebody new turns up in the lobby beside you. Not heard by the person arriving, who has just walked into a room full of people rather than watched them all walk in |
| `leave.wav`    | somebody is gone from the room for good, waiting or playing — walked out, or dropped and never came back. Not while a seat is merely being held: a host who has gone quiet is being waited for rather than written off |
| `pause.wav`    | a player drops mid-game and the 60s reconnect grace starts, stopping play for everyone. If they never return, `leave.wav` follows when the minute is up; if they do, the overlay simply goes |
| `win.wav`      | the game is decided and you took it                    |
| `lose.wav`     | the game is decided and you did not. Watchers hear neither — they have not won and have not lost |

**The files here now are placeholders**, synthesised so the game is not silent
before real ones are chosen. They are meant to be replaced. Deleting one without
putting anything in its place is also fine: a file that will not load leaves that
one sound silent and the game otherwise unchanged.

## Picking a replacement for `capture.wav`

This one is played back faster to raise its pitch — up to a fourteenth above the
file as recorded, by the deep end of a long chain — so it wants to be:

- **short**: 100–250ms. At the top of the climb it plays about 2.2× faster, so
  250ms becomes roughly 110ms.
- **percussive, with a clean transient**: a ping, blip or pluck. Anything with a
  reverb tail turns to a chirp when it is sped up.
- **bright enough to survive**, but not already shrill — it only goes up from
  where it starts.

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
