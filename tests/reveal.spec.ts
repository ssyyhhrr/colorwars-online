import { expect, test, type Browser, type Page } from "@playwright/test";
import { io as connect, type Socket as AnySocket } from "socket.io-client";
import { must } from "../shared/at";
import type { ClientToServerEvents, CreateReply, ServerToClientEvents } from "../shared/protocol";
import type { GameStarted } from "../shared/types";

type Socket = AnySocket<ServerToClientEvents, ClientToServerEvents>;
const io = (url: string, opts: Parameters<typeof connect>[1]): Socket => connect(url, opts);
import { REVEAL_TOTAL_MS } from "../shared/timing";

/**
 * The draw has to end when the server says it ends.
 *
 * No board is playable until the opening wheel is done, and the server holds
 * every clock off for exactly `REVEAL_TOTAL_MS` from `game:start` — a window it
 * fixes once and never extends. So the overlay has to come down on that same
 * schedule no matter what happens while it is up, or the seat drawn to open
 * watches their own time run down behind an animation they cannot move through.
 *
 * The case that used to break it is somebody walking out mid-draw. Leaving on
 * purpose has no grace period, so the turn is handed on at once, and the wheel
 * used to re-arm its timers from that moment and stay up for another full spin.
 *
 * The room is driven from a socket rather than a third browser: the wheel has
 * to be timed against the moment the game actually started, and only a client
 * that sees `game:started` knows both when that was and which seat was drawn.
 */

/** Where the server is, matching `playwright.config.ts`'s baseURL. */
const SERVER = "http://localhost:5173";

/** Comfortably past the 1700ms spin, comfortably inside the 2900ms whole. */
const LEAVE_AT_MS = 2400;

/**
 * The wheel is allowed to outlast its window by a render or two, but not by
 * anything a player would notice. The failure this guards against overshoots by
 * a whole `LEAVE_AT_MS`, so there is a wide gap to sit in.
 */
const TOLERANCE_MS = 600;

interface Watcher {
  page: Page;
  name: string;
}

async function joinAs(browser: Browser, name: string, code: string): Promise<Watcher> {
  const page = await browser.newContext().then((c) => c.newPage());
  await page.goto("/");
  await page.getByPlaceholder("e.g. Hayden").fill(name);
  await page.locator(".code-input").fill(code);
  await page.getByRole("button", { name: "Join", exact: true }).click();
  return { page, name };
}

/**
 * When the draw appeared and when it was taken off the DOM, by the watching
 * browser's own clock. Installed before the game starts, so the overlay's whole
 * life is caught rather than polled for.
 */
async function timeTheDraw(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __drawFrom?: number | null;
      __drawTo?: number | null;
      __drawObs?: MutationObserver;
    };
    w.__drawFrom = null;
    w.__drawTo = null;
    w.__drawObs?.disconnect();
    const obs = new MutationObserver(() => {
      const up = !!document.querySelector(".reveal-overlay");
      if (up && w.__drawFrom == null) w.__drawFrom = performance.now();
      if (!up && w.__drawFrom != null && w.__drawTo == null) w.__drawTo = performance.now();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    w.__drawObs = obs;
  });
}

async function drawLifetime(page: Page): Promise<number | null> {
  const { from, to } = await page.evaluate(() => {
    const w = window as unknown as { __drawFrom?: number | null; __drawTo?: number | null };
    return { from: w.__drawFrom ?? null, to: w.__drawTo ?? null };
  });
  return from == null || to == null ? null : Math.round(to - from);
}

test("the draw ends on schedule when the seat it drew walks out", async ({ browser }) => {
  test.setTimeout(90_000);

  const sockets: Socket[] = [];
  const host = io(SERVER, { transports: ["websocket"], forceNew: true });
  sockets.push(host);
  await new Promise<void>((r) => host.on("connect", () => r()));

  const made = await new Promise<CreateReply>((r) => host.emit("room:create", { name: "Hosty" }, r));
  if (!made.ok) throw new Error(`the room should be created: ${made.error}`);
  const code = made.code;

  // Two watchers, so that whichever seat is drawn there is always one left to
  // watch from — including when the draw lands on a watcher itself.
  const cara = await joinAs(browser, "Cara", code);
  const dan = await joinAs(browser, "Dan", code);
  for (const w of [cara, dan]) {
    await expect(w.page.locator(".player-list li")).toHaveCount(3);
    await timeTheDraw(w.page);
  }

  const startedP = new Promise<GameStarted>((r) => host.once("game:started", r));
  await new Promise((r) => host.emit("game:start", r));
  const started = await startedP;
  const drawn = started.game.currentTurn;
  const names = started.game.players.map((p) => p.name);
  const drawnName = names[drawn];

  // Whoever was drawn is the one who walks out; anybody else can watch.
  const watcher = drawnName === cara.name ? dan : cara;

  await new Promise((r) => setTimeout(r, LEAVE_AT_MS));
  if (drawnName === "Hosty") {
    host.emit("room:leave");
  } else {
    const leaver = drawnName === cara.name ? cara : dan;
    await leaver.page.getByRole("button", { name: "Leave" }).click();
  }

  // Well past both the honest end and the one the re-armed timer would have.
  await new Promise((r) => setTimeout(r, LEAVE_AT_MS + REVEAL_TOTAL_MS + 1200));

  const life = await drawLifetime(watcher.page);
  expect(life, `${watcher.name} should have seen the draw come and go`).not.toBeNull();
  expect(
    must(life, "the draw's lifetime"),
    `the draw ran for ${life}ms after ${drawnName} left at ${LEAVE_AT_MS}ms; ` +
      `the server stopped holding the clocks at ${REVEAL_TOTAL_MS}ms`,
  ).toBeLessThan(REVEAL_TOTAL_MS + TOLERANCE_MS);

  for (const s of sockets) s.disconnect();
});
