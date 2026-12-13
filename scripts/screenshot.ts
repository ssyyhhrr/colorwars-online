/**
 * Redraws the pictures in the README: one game, seen on a desktop and on a
 * phone, a few rounds in.
 *
 *   npm run screenshot
 *
 * Starts the dev server (or uses one already on 5173), seats four players in
 * one room, and plays a fixed line of moves chosen by a seeded random pick
 * among whatever squares are open to the player whose turn it is. Same seed,
 * same board — as long as the seat draw lands the same way, which it need not:
 * if a picture comes out dull, change SEED and run it again.
 *
 * Writes `.github/screenshots/desktop.png` and `.github/screenshots/phone.png`.
 * Set CHROMIUM_PATH to use a Chromium other than Playwright's own.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type Page, chromium, devices } from "@playwright/test";
import { at } from "../shared/at";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, ".github", "screenshots");
const BASE_URL = "http://localhost:5173";
const SEED = 7;
const MOVES = 40;
const NAMES = ["Hayden", "Robin", "Sasha", "Jules"];

/** mulberry32: small, seedable, good enough to pick squares. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function isUp(): Promise<boolean> {
  try {
    return (await fetch(BASE_URL)).ok;
  } catch {
    return false;
  }
}

async function startDevServer(): Promise<ChildProcess | null> {
  if (await isUp()) return null;
  const child = spawn("npm", ["run", "dev"], { cwd: root, stdio: "ignore", detached: true });
  for (let i = 0; i < 60; i++) {
    if (await isUp()) return child;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`the dev server did not come up on ${BASE_URL}`);
}

async function openHome(
  browser: Browser,
  name: string,
  options: Parameters<Browser["newContext"]>[0],
): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE_URL, ...options });
  const page = await context.newPage();
  await page.goto("/");
  await page.getByPlaceholder("e.g. Hayden").fill(name);
  return page;
}

async function main(): Promise<void> {
  const server = await startDevServer();
  const chromiumPath = process.env["CHROMIUM_PATH"];
  const browser = await chromium.launch(chromiumPath ? { executablePath: chromiumPath } : {});
  try {
    const desktop = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    const phone = devices["iPhone 13"];
    const quiet = { viewport: { width: 800, height: 600 } };
    const pages = [
      await openHome(browser, at(NAMES, 0), desktop),
      await openHome(browser, at(NAMES, 1), phone),
      await openHome(browser, at(NAMES, 2), quiet),
      await openHome(browser, at(NAMES, 3), quiet),
    ];
    const host = at(pages, 0);

    await host.getByRole("button", { name: "Create a room" }).click();
    const code = ((await host.locator(".room-code").innerText()).match(/[A-Z0-9]{4}/) ?? [])[0];
    if (!code) throw new Error("the lobby did not show a room code");
    for (const guest of pages.slice(1)) {
      await guest.locator(".code-input").fill(code);
      await guest.getByRole("button", { name: "Join", exact: true }).click();
    }
    await host
      .locator(".player-list li")
      .nth(NAMES.length - 1)
      .waitFor();
    await host.getByRole("button", { name: "Start game" }).click();

    const random = rng(SEED);
    for (let move = 0; move < MOVES; move++) {
      // Whoever has open squares plays one: usually the player whose turn it
      // is, sometimes another setting a premove. Either makes a fine picture.
      let mover: Page | undefined;
      let open: number[] = [];
      for (let tries = 0; !mover && tries < 300; tries++) {
        for (const page of pages) {
          const cells = await page
            .locator(".board .cell")
            .evaluateAll((all) =>
              all.flatMap((cell, i) => (cell.classList.contains("clickable") ? [i] : [])),
            );
          if (cells.length) [mover, open] = [page, cells];
        }
        if (!mover) await new Promise((r) => setTimeout(r, 100));
      }
      if (!mover) throw new Error(`nobody could move at move ${move + 1}`);
      await mover
        .locator(".board .cell")
        .nth(at(open, Math.floor(random() * open.length)))
        .click();
    }
    // Let the last cascade settle before taking the pictures.
    await host.waitForTimeout(4000);

    mkdirSync(outDir, { recursive: true });
    // Clicking a square can scroll the page; the pictures start at the top.
    for (const page of pages) await page.evaluate(() => window.scrollTo(0, 0));
    await at(pages, 0).screenshot({ path: path.join(outDir, "desktop.png"), fullPage: true });
    await at(pages, 1).screenshot({ path: path.join(outDir, "phone.png"), fullPage: true });
    console.log(`Wrote desktop.png and phone.png to ${path.relative(root, outDir)}/`);
  } finally {
    await browser.close();
    if (server?.pid) process.kill(-server.pid);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
