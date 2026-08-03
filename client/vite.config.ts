import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));

// scripts/dev.ts sets this to the port the game server actually bound to, which
// may not be 3001 if something else already had it.
const serverPort = Number(process.env.COLORWARS_SERVER_PORT) || 3001;

export default defineConfig({
  root,
  plugins: [react()],
  server: {
    /**
     * Named as an address rather than left to `localhost`, which is a name and
     * not a decision: what it resolves to differs between the listening side
     * and the connecting side, and on a host that answers it with `::1` first
     * the dev server ends up bound to IPv6 loopback alone. A browser hides
     * that — it tries both families and one of them works — but anything
     * dialling from Node does not, and it gets a flat connection refused on
     * 127.0.0.1.
     *
     * That is not a hypothetical: `tests/reveal.spec.ts` drives its room from a
     * plain socket rather than a third browser, and Playwright's own readiness
     * check for this server is a Node fetch as well. Both went to an address
     * nothing was listening on, so the spec hung until it timed out without
     * ever reaching an assertion.
     *
     * Loopback either way — this is a dev server and has no business on the
     * network — so the only thing given up is reaching it over IPv6, which
     * nothing needs. `host: true` would cover both, and would also publish it
     * to the LAN.
     */
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/socket.io': {
        target: `http://localhost:${serverPort}`,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
