import { defineConfig } from '@playwright/test';

/**
 * The browser end of the test suite. `scripts/e2e.ts` still covers the server on
 * its own — clock accounting, rejoin tokens, the move window — and is quicker
 * for it; this is here for the things that only exist once there is a screen,
 * which today means the callouts thrown off the chips.
 *
 * One worker: the two contexts in a spec share a room, and a second spec
 * running beside them would be a second room on the same server rather than an
 * isolated one.
 *
 * Vite serves the client on 5173 and proxies `/socket.io` through to whatever
 * port the game server bound to (see `client/vite.config.ts`), so one baseURL
 * reaches both halves of the app. `reuseExistingServer` attaches to a dev server
 * that is already up rather than failing on the busy port — the same assumption
 * the dev workflow already makes about 5173.
 */
export default defineConfig({
  testDir: 'tests',
  workers: 1,
  use: { baseURL: 'http://localhost:5173' },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
