import { type Socket, io } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/protocol";

/** Set by the build; null under the dev server. See `buildId` in vite.config.ts. */
declare const __BUILD_ID__: string | null;

/** The server build this tab last reloaded to catch up with, if any. */
const RELOADED_FOR_KEY = "colorwars-reloaded-for";

// Same-origin in production; the Vite dev server proxies /socket.io to :3001.
export const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io();

/**
 * The server is running a different build from the one this page was loaded
 * from. That is a tab left open through a deploy — phones keep a backgrounded
 * tab suspended for days and wake it without reloading — and its code may read
 * what the server now sends differently: a page from before teams coloured
 * every circle in a 2v2 the first team's colour. Reloading picks up the current
 * page, and finds its way back to any seat the same way a refresh does.
 *
 * Only once per server build. If a reload somehow brings the same old page back
 * — something in between holding on to it — reloading again would never end,
 * and a stale page is better than a tab that cannot stop refreshing.
 */
socket.on("server:build", (serverBuild: unknown) => {
  if (!__BUILD_ID__ || typeof serverBuild !== "string" || serverBuild === __BUILD_ID__) return;
  try {
    if (sessionStorage.getItem(RELOADED_FOR_KEY) === serverBuild) return;
    sessionStorage.setItem(RELOADED_FOR_KEY, serverBuild);
  } catch {
    // Storage refused (private browsing on some browsers): without a way to
    // remember that it already tried, a reload is a risk of a loop. Stay put.
    return;
  }
  location.reload();
});

/**
 * Somebody is asking for a seat this tab is holding, and the server wants to
 * know whether anybody is still in it before it decides. Answering is the whole
 * of it — that a reply comes back at all is the answer.
 *
 * On the socket rather than on a screen, because it has to be answered whatever
 * this tab happens to be showing. A tab sitting on the home screen still holds
 * its seat until it says otherwise, and one that went quiet while a game was up
 * would be giving that seat away to whoever asked next.
 */
socket.on("room:probe", (ack: () => void) => {
  if (typeof ack === "function") ack();
});
