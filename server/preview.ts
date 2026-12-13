/**
 * What a link to this game says about itself in the chat it was pasted into,
 * before anybody has clicked it.
 *
 * The tags themselves live in `client/index.html`, because the crawlers that
 * read them do not run JavaScript and so never see anything the app decides.
 * But a link to a room is a different offer from a link to the game — somebody
 * is holding a table open and waiting — and that is worth saying while it is
 * still true.
 *
 * It is said on the line above the title, the small one Discord reserves for
 * whose site this is. The page itself leaves that line off: with the name of
 * the game in it, it only said the name of the game twice. A room has
 * something of its own to put there, so a room link gets one spliced in.
 *
 * Nothing else moves. The title is the game's name either way, and the
 * description is what the game is either way — whoever the link was sent to may
 * never have heard of any of this, and the invitation is worth more if it comes
 * with what they are being invited to.
 */

/**
 * The tag a room's line goes in above. Matched word for word rather than by
 * picking the page apart, so there is no HTML parsing here at all: this is our
 * own file, and the string is its own marker. `hasAnchor` is what keeps the two
 * honest — rewrite the page without rewriting this and the server says so at
 * startup rather than quietly serving bare previews forever.
 */
export const ANCHOR = '<meta property="og:title"';

/** The little a link preview needs to know about a room. */
export interface RoomFacts {
  code: string;
  hostName: string;
  /** Play has begun, so the door is open to watchers rather than to players. */
  started: boolean;
}

/**
 * The one line a room gets to itself. Short, because it is set small and grey
 * and sits above everything else.
 *
 * Deliberately nothing that changes minute to minute — no player count, no
 * whose turn it is. A preview is built once, when the link is posted, and then
 * sits in the channel; anything that moves would only be wrong later. Which of
 * the two verbs it is does not move: a game under way stays under way.
 */
export function roomLineFor(room: RoomFacts): string {
  const verb = room.started ? "Watch" : "Join";
  return `${verb} room ${room.code}, hosted by ${room.hostName}`;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

/**
 * A player's name goes into this, and a player's name is whatever they typed.
 * It lands inside a double-quoted attribute, so those four characters are the
 * whole of what could break out of one; an apostrophe is safe where it sits.
 */
function escapeAttr(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => ESCAPES[ch] ?? ch);
}

/** Is the page still carrying the tag we are about to go looking for? */
export function hasAnchor(html: string): boolean {
  return html.includes(ANCHOR);
}

/** The page as served, with the room's line put in above the title. */
export function withRoomLine(html: string, line: string): string {
  const tag = `<meta property="og:site_name" content="${escapeAttr(line)}" />`;
  // Replaced by a function rather than by a string: a replacement string reads
  // `$` as a back-reference, and there is nothing stopping a player calling
  // themselves `$1`.
  return html.replace(ANCHOR, () => `${tag}\n    ${ANCHOR}`);
}
