/**
 * Dev orchestrator: starts the game server, waits for it to announce which port
 * it actually got (it walks past busy ones), then starts Vite pointed at that
 * port. Vite finds its own free port for the client.
 */
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX_CLI = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const VITE_CLI = path.join(root, "node_modules", "vite", "bin", "vite.js");
const PORT_ANNOUNCE = /^COLORWARS_PORT=(\d+)$/m;
const STARTUP_TIMEOUT_MS = 30_000;

const children: ChildProcess[] = [];
let shuttingDown = false;

function shutdown(code = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

/** Prefixes each line so server and client output stay tellable apart. */
function pipeOutput(child: ChildProcess, label: string, onLine?: (line: string) => void): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        onLine?.(line);
        if (PORT_ANNOUNCE.test(line)) continue; // internal signal, not for humans
        console.log(`[${label}] ${line}`);
      }
    });
  }
}

function startServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, "watch", "server/index.ts"], {
      cwd: root,
      env: { ...process.env, COLORWARS_ANNOUNCE_PORT: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Server did not report a port within 30s."));
    }, STARTUP_TIMEOUT_MS);

    pipeOutput(child, "server", (line) => {
      const match = PORT_ANNOUNCE.exec(line);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Number(match[1]));
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Server exited with code ${code} before starting.`));
      } else if (!shuttingDown) {
        console.error("[dev] Server stopped — shutting down.");
        shutdown(code ?? 1);
      }
    });
    child.on("error", reject);
  });
}

function startClient(serverPort: number): void {
  const child = spawn(process.execPath, [VITE_CLI, "--config", "client/vite.config.ts"], {
    cwd: root,
    env: { ...process.env, COLORWARS_SERVER_PORT: String(serverPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  pipeOutput(child, "client");
  child.on("exit", (code) => {
    if (shuttingDown) return;
    console.error("[dev] Vite stopped — shutting down.");
    shutdown(code ?? 1);
  });
}

startServer()
  .then((port) => {
    if (port !== 3001) console.log(`[dev] Port 3001 was busy — game server is on ${port} instead.`);
    startClient(port);
  })
  .catch((err: unknown) => {
    console.error(`[dev] ${err instanceof Error ? err.message : String(err)}`);
    shutdown(1);
  });
