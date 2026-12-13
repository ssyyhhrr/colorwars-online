import type { Server } from "node:http";

export const DEFAULT_PORT = 3001;
export const MAX_PORT_ATTEMPTS = 20;

/** Resolves true if the bind succeeded, false if the port was taken. */
function tryListen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve(false);
      else reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port);
  });
}

export interface ListenOptions {
  preferred: number;
  /** When false, a busy port is a hard failure instead of moving to the next one. */
  allowFallback: boolean;
  attempts?: number;
  onFallback?: (busy: number) => void;
}

/**
 * Binds `server` to `preferred`, walking up to the next port when it is busy.
 * Returns the port actually bound.
 */
export async function listenWithFallback(
  server: Server,
  { preferred, allowFallback, attempts = MAX_PORT_ATTEMPTS, onFallback }: ListenOptions,
): Promise<number> {
  const limit = allowFallback ? attempts : 1;
  for (let i = 0; i < limit; i++) {
    const port = preferred + i;
    if (await tryListen(server, port)) return port;
    // Only when another attempt actually follows. Naming the next port on the
    // final try — or when `PORT` was set and there is no next try at all —
    // contradicts the error thrown just below, and sends whoever is reading
    // the logs looking for a server on a port nothing ever bound to.
    if (i < limit - 1) onFallback?.(port);
  }
  const range = limit === 1 ? `${preferred}` : `${preferred}-${preferred + limit - 1}`;
  throw new Error(
    allowFallback
      ? `No free port found in range ${range}. Close whatever is using them and try again.`
      : `Port ${preferred} is already in use. PORT was set explicitly, so no fallback was attempted.`,
  );
}
