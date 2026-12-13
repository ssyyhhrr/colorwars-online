/**
 * Runs `scripts/e2e.ts` against a server of its own, so `npm test` needs
 * nothing started by hand. With E2E_URL set it leaves the server to you and
 * runs the suite against that instead.
 */
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX_CLI = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const PORT = 3101;

function run(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(process.execPath, [TSX_CLI, ...args], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
}

async function waitForHealth(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the game server did not answer ${url}`);
}

async function main(): Promise<number> {
  if (process.env["E2E_URL"]) {
    const suite = run(["scripts/e2e.ts"]);
    return new Promise((resolve) => suite.on("exit", (code) => resolve(code ?? 1)));
  }
  const server = run(["server/index.ts"], { PORT: String(PORT) });
  try {
    await waitForHealth(`http://127.0.0.1:${PORT}/healthz`);
    const suite = run(["scripts/e2e.ts"], { E2E_URL: `http://localhost:${PORT}` });
    return await new Promise((resolve) => suite.on("exit", (code) => resolve(code ?? 1)));
  } finally {
    server.kill();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
