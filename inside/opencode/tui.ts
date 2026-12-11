// Collie's part for opencode (ADR 0140, `bridge/inside/WIRE.md` in the Collie repository): a TUI plugin
// that runs inside the person's opencode TUI and dials every Collie bridge on this machine over the
// inside wire, version 1. It says hello, takes a prompt or a WalkyTalky message and hands it to the
// session the TUI shows through the TUI's own client, reports the turn and whether the input box holds
// a draft (never its text, except to a `draft` question), and says bye when it stops.
//
// WHY A TUI PLUGIN. opencode's server can be shared by several TUIs (the service), so a server plugin
// runs in a process that is not the pane's foreground and cannot be placed. A TUI plugin runs in the
// process in the pane, and `api.client` is that TUI's own client to whichever server it uses: a submit
// reaches the pane's own session by construction (ADR 0143's finding, kept). opencode 2.x loads a TUI
// plugin from a folder: `<config>/plugins/<name>/tui.ts`.
//
// WHAT IT NEVER DOES (ADR 0140, decision 10): call anything that runs a completion beyond the person's
// own prompt, start a program, write a file, or read a key, a token or a credential. The environment it
// reads is the multiplexer markers, HOME and XDG_STATE_HOME. `guard.spec.ts` beside it holds that.
//
// SELF-CONTAINED by design: the linker copies this one file, and opencode loads it with node's modules
// only. The wire rules are copies of the Claude mod's (`inside/claude/hooks/core.ts`); the tests pin
// them to the bridge's own.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

/** The wire version this part speaks. */
export const WIRE_VERSION = 1;
/** How this part names its program on the wire. An open word: the bridge only logs it. */
export const HARNESS = "opencode";
/** The plugin id opencode keys this part by. It must stay the same across versions: the memory store is keyed by it. */
export const PLUGIN_ID = "collie.inside";
/**
 * What this part can do. No `steer`: the bridge never routes a steer by data, and a submit always
 * queues as its own turn. No asks: the bridge's hold is built for Claude Code's permission hook.
 */
export const CAPABILITIES = ["send", "mail", "draft", "draft.state", "wake"] as const;
/** The ask kinds this part answers: none. Permissions and questions stay on the screen road. */
export const ASK_KINDS = [] as const;

/** The multiplexer marker variables, the ones Collie's hook emitter reads. Each is read by a literal name. */
export const MARKER_NAMES = [
  "TMUX_PANE",
  "TMUX",
  "TERN_PANE",
  "TERN_PANE_SOCKET",
  "ZELLIJ_PANE_ID",
  "ZELLIJ_SESSION_NAME",
  "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "REX_BLOCK",
  "REX_SERVER",
] as const;

/** A bridge that said "not mine" is asked again after this long. */
export const NOT_MINE_RETRY_MS = 5 * 60_000;
/** The reason a bridge gives when it cannot place a hello that names no pid. */
export const NO_PID = "no-pid";
/** Where a bridge answered `no-pid`, the waits before the next hello, one per answer in a row; then the five minutes. */
export const NO_PID_RETRY_MS = [1000, 3000, 10_000, 30_000] as const;
/** A bridge that did not answer is tried again after these waits, the last one repeating. */
export const DOWN_RETRY_MS = [1000, 5000, 30_000, 60_000] as const;
/** How often the hook target folder is read again for a bridge that started later. */
export const RESCAN_MS = 60_000;
/** How long one poll asks the bridge to wait. The bridge's own limit is 25 s. */
export const POLL_WAIT_MS = 25_000;
/** The time limit of one hello or event post. A bridge that does not answer in it counts as down. */
export const REQUEST_MS = 5000;
/** After a state word's post failed (no answer, a 429, a 5xx), the waits before it is said again. */
export const STATE_RETRY_MS = [1000, 5000, 15_000] as const;
/** How often the part looks at the route and the input box: opencode has no event for either. */
export const WATCH_MS = 250;
/** How many command ids the part remembers having acted on, newest kept. */
export const TAKEN_KEEP = 64;
/** The most hook target files read. */
export const TARGETS_MAX = 32;
/** The longest draft the part reports; a longer one is reported as a failure, never cut. */
export const DRAFT_MAX = 32 * 1024;
/** The longest command text the part acts on. */
export const COMMAND_TEXT_MAX = 48 * 1024;
/** The most renderables one search for the input box visits. */
export const BOX_SEARCH_MAX = 20_000;
/** How long the watch waits before it searches the tree again after a search that found no box. */
export const BOX_RESEARCH_MS = 1000;
/** The largest answer body read from a bridge. */
const ANSWER_MAX = 256 * 1024;
/** The most posts one saying of the state words makes before it hands the rest to the retry ladder. */
const SAY_ROUNDS = 4;
/** The host part of every request URL: the socket is what is dialled. */
const HOST = "collie";

const TARGET_FILE = /^[0-9a-f]{16}\.json$/u;
const PART_ID = /^[A-Za-z0-9_-]{16,64}$/u;
const COMMAND_ID = /^[A-Za-z0-9_-]{8,64}$/u;
const SHORT_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

/**
 * The errors opencode's server answers when it ran nothing (ADR 0143, measured on opencode 2.2.7): the
 * prompt did not enter, so the bridge may run the screen road once (`dropped`). Any other error may come
 * after the request was written, and the bridge reads it as "may have arrived".
 */
const REFUSED_TAGS: ReadonlySet<string> = new Set(["SessionNotFoundError", "InvalidRequestError", "ConflictError"]);

/** A JSON value as `JSON.parse` returns it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = { [key: string]: Json };

/** A value's own primitive tag: `[object String]`, `[object Object]`. A parsed document cannot spoof it. */
const tagOf = (value: Json | undefined): string => Object.prototype.toString.call(value);

/** The object a JSON text holds, or null for anything else. Never throws. */
export function objectOf(text: string): JsonRecord | null {
  let value: Json;
  try {
    // SAFETY: `JSON.parse` output IS a Json value by construction; there is nothing else it can return.
    value = JSON.parse(text) as Json;
  } catch {
    return null;
  }
  // SAFETY: the tag `[object Object]` of a parsed document is a plain object of Json values.
  return tagOf(value) === "[object Object]" ? (value as JsonRecord) : null;
}

const isText = (value: Json | undefined): value is string => tagOf(value) === "[object String]";
const stringOf = (value: Json | undefined): string | null => (isText(value) ? value : null);
const numberOf = (value: Json | undefined): number | null => (tagOf(value) === "[object Number]" && Number.isFinite(value) ? Number(value) : null);

// ── Finding the bridges ─────────────────────────────────────────────────────────────────────────

/** The hook target folder: `$XDG_STATE_HOME/collie/hook-targets`, else `~/.local/state/collie/hook-targets`. */
export function targetsDir(home: string | undefined, xdgStateHome: string | undefined): string | null {
  const xdg = xdgStateHome?.trim() ?? "";
  if (xdg.startsWith("/")) return `${xdg}/collie/hook-targets`;
  const base = home?.trim() ?? "";
  return base.startsWith("/") ? `${base}/.local/state/collie/hook-targets` : null;
}

/** Whether a folder entry is a hook target file. */
export function isTargetFile(name: string): boolean {
  return TARGET_FILE.test(name);
}

/** The socket a hook target file names for this wire version, or null (no wire, another version, bad file). */
export function socketOfTarget(text: string): string | null {
  const row = objectOf(text);
  if (row === null || numberOf(row.schemaVersion) !== 1) return null;
  const inside = row.inside;
  if (tagOf(inside) !== "[object Object]") return null;
  // SAFETY: the tag check above passed, and `[object Object]` from a parsed document is a plain object.
  const wire = inside as JsonRecord;
  if (numberOf(wire.wire) !== WIRE_VERSION) return null;
  const socket = stringOf(wire.socket);
  return socket !== null && socket.startsWith("/") && socket.length <= 1024 ? socket : null;
}

/** The pid's start time out of `/proc/self/stat`: field 22, read after the LAST `)`. Null for anything else. */
export function startOfStat(text: string): number | null {
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const start = text.slice(close + 1).trim().split(/\s+/u)[19];
  return start !== undefined && /^\d+$/u.test(start) ? Number(start) : null;
}

/** The version the linker's marker line names (`// collie-inside part opencode <version>`), or null. */
export function versionOfMarker(text: string): string | null {
  const first = text.split("\n", 1)[0] ?? "";
  const match = /^\/\/ collie-inside part opencode (\S{1,64})\s*$/u.exec(first);
  return match?.[1] ?? null;
}

// ── Speaking the wire ───────────────────────────────────────────────────────────────────────────

/** What a hello says, before it is written. */
export interface HelloFacts {
  readonly harnessVersion: string | null;
  readonly partVersion: string | null;
  readonly session: string | null;
  readonly cwd: string | null;
  readonly pid: number;
  readonly pidStartTime: number | null;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The hello body. Only marker variables that hold a value go out. */
export function helloBody(facts: HelloFacts): string {
  const env: Record<string, string> = {};
  for (const name of MARKER_NAMES) {
    const value = facts.env[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return JSON.stringify({
    wire: WIRE_VERSION,
    harness: HARNESS,
    harnessVersion: facts.harnessVersion,
    partVersion: facts.partVersion,
    session: facts.session,
    cwd: facts.cwd,
    pid: facts.pid,
    pidStartTime: facts.pidStartTime,
    env,
    capabilities: CAPABILITIES,
    asks: ASK_KINDS,
  });
}

/** What a bridge said to the hello. */
export type HelloAnswer = { readonly mine: true; readonly part: string } | { readonly mine: false; readonly reason: string };

/** A hello answer, or null for a body that is not one (the bridge is then treated as down). */
export function parseHelloAnswer(status: number, text: string): HelloAnswer | null {
  if (status !== 200) return null;
  const row = objectOf(text);
  if (row === null || numberOf(row.wire) !== WIRE_VERSION) return null;
  if (row.mine === true) {
    const part = stringOf(row.part);
    return part !== null && PART_ID.test(part) ? { mine: true, part } : null;
  }
  return row.mine === false ? { mine: false, reason: stringOf(row.reason) ?? "unknown" } : null;
}

/** How long a "not mine" answer is left alone: the `no-pid` ladder step, else five minutes. */
export function notMineWaitMs(reason: string, noPidAnswers: number): number {
  return reason === NO_PID ? (NO_PID_RETRY_MS[noPidAnswers] ?? NOT_MINE_RETRY_MS) : NOT_MINE_RETRY_MS;
}

/** A command from `next`. */
export type Command =
  | { readonly id: string; readonly kind: "prompt" | "steer"; readonly text: string }
  /** `overDraft`: the person chose Deliver now, so the box is not read and the draft stays. */
  | { readonly id: string; readonly kind: "mail"; readonly text: string; readonly overDraft?: true }
  | { readonly id: string; readonly kind: "answer"; readonly ask: string; readonly decision: "allow" | "deny" }
  | { readonly id: string; readonly kind: "draft" };

/** A command body, or null for anything that is not a well-formed command of this wire. */
export function parseCommand(text: string): Command | null {
  const row = objectOf(text);
  if (row === null || numberOf(row.wire) !== WIRE_VERSION) return null;
  const id = stringOf(row.id);
  if (id === null || !COMMAND_ID.test(id)) return null;
  const kind = stringOf(row.kind);
  if (kind === "prompt" || kind === "mail" || kind === "steer") {
    const body = stringOf(row.text);
    if (body === null || body.length === 0 || body.length > COMMAND_TEXT_MAX) return null;
    if (kind === "mail" && row.overDraft === true) return { id, kind, text: body, overDraft: true };
    return { id, kind, text: body };
  }
  if (kind === "answer") {
    const ask = stringOf(row.ask);
    const decision = stringOf(row.decision);
    if (ask === null || !SHORT_ID.test(ask)) return null;
    return decision === "allow" || decision === "deny" ? { id, kind, ask, decision } : null;
  }
  return kind === "draft" ? { id, kind } : null;
}

/** The longest `detail` a `failed` carries. */
export const FAIL_DETAIL_MAX = 160;
/** The window a detail is checked against the text with. */
const TEXT_WINDOW = 12;

/**
 * The plain-words detail of a `failed`: an error's class and message in one line, capped. Never the
 * command's text: the line is cut where any run of {@link TEXT_WINDOW} characters of it starts.
 */
export function failDetail(cause: unknown, text: string): string | null {
  const plain = Object.prototype.toString.call(cause) === "[object String]";
  const name = cause instanceof Error ? cause.name : plain ? "" : "Error";
  const said = cause instanceof Error ? cause.message : plain ? String(cause) : "";
  const joined = name !== "" && said !== "" ? `${name}: ${said}` : name !== "" ? name : said;
  const line = joined.slice(0, FAIL_DETAIL_MAX * 2).replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim();
  if (line === "") return null;
  const at = textAt(line, text);
  if (at === -1) return line.slice(0, FAIL_DETAIL_MAX);
  const kept = line.slice(0, at).trim();
  return `${kept === "" ? "" : `${kept} `}(text not shown)`.slice(0, FAIL_DETAIL_MAX);
}

/** Where in `line` the text, or any run of {@link TEXT_WINDOW} characters of it, first starts; -1 for nowhere. */
function textAt(line: string, text: string): number {
  const body = text.trim();
  if (body === "") return -1;
  if (body.length <= TEXT_WINDOW) return line.indexOf(body);
  let first = -1;
  for (let at = 0; at + TEXT_WINDOW <= body.length; at += 1) {
    const found = line.indexOf(body.slice(at, at + TEXT_WINDOW));
    if (found !== -1 && (first === -1 || found < first)) first = found;
  }
  return first;
}

/** The `failed` event of a command, with its reason and, when there is one, its detail. */
export function failedEvent(part: string, cmd: string, reason: string, detail: string | null): string {
  return JSON.stringify(detail === null ? { part, kind: "failed", cmd, reason } : { part, kind: "failed", cmd, reason, detail });
}

/** The event a draft question is answered with: the box as it stands, or a failure past the cap. */
export function draftEvent(part: string, cmd: string, box: Box): string {
  if (box.text.length > DRAFT_MAX) return JSON.stringify({ part, kind: "failed", cmd, reason: "too-long" });
  const caret = Number.isInteger(box.cursor) && box.cursor >= 0 && box.cursor <= box.text.length ? box.cursor : null;
  return JSON.stringify({ part, kind: "draft", cmd, text: box.text, caret });
}

/** Whether a box text is a draft: any text at all. A box of spaces is the person's too. */
export function holdsDraft(text: string): boolean {
  return text.length > 0;
}

/** The turn as the part last saw it, with the count of the word that said so. */
export interface TurnWord {
  readonly kind: "turn.start" | "turn.end";
  readonly reason?: string;
  readonly seq: number;
}

/** Whether a state word's post failed and is to be said again: no answer in time, a 429, a 5xx. */
export function stateLost(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

/** The ids acted on, with one more, newest kept. */
export function remember(taken: readonly string[], id: string): string[] {
  return [...taken.filter((item) => item !== id), id].slice(-TAKEN_KEEP);
}

/**
 * The message id a command goes to opencode under. opencode needs the `msg_` prefix, and the same
 * command id always gives the same message id, so the server's own replay holds across a reload.
 */
export function messageIdOf(commandId: string): string {
  return `msg_collie${createHash("sha256").update(commandId).digest("hex").slice(0, 32)}`;
}

// ── The opencode side ───────────────────────────────────────────────────────────────────────────

/** The input box as read: its text and the caret's offset. */
export interface Box {
  readonly text: string;
  readonly cursor: number;
}

/**
 * One renderable of opencode's TUI tree, as far as this part looks at it. The fields are opencode's own
 * (OpenTUI's `Renderable`, `TextareaRenderable`); each is checked before it is used.
 */
export interface BoxNode {
  readonly plainText?: string;
  readonly cursorOffset?: number;
  readonly isDestroyed?: boolean;
  readonly getChildren?: () => readonly BoxNode[];
}

/** One event of opencode's data stream (`api.data.listen`). */
export interface DataEvent {
  readonly type?: string;
  readonly data?: { readonly sessionID?: string } | null;
}

/** The stored item opencode answers a submit with (its session inbox). */
export interface InboxItem {
  readonly id?: string;
  readonly payload?: { readonly text?: string } | null;
}

/** The acted-on ids as kept in opencode's per-plugin memory store. */
export interface TakenIds {
  ids: string[];
}

/** The part of opencode's v2 TUI plugin API this part uses (`api` in `setup(api)`), as opencode 2.5.1 builds it. */
export interface OpencodeApi {
  readonly app?: { readonly version?: string };
  readonly ui: { readonly router: { current(): { readonly type?: string; readonly sessionID?: string } | undefined } };
  readonly client: {
    readonly session: {
      prompt(input: { sessionID: string; id: string; text: string; delivery: "queue" }): Promise<InboxItem | undefined>;
    };
  };
  readonly data: {
    listen(receive: (event: { readonly details?: DataEvent }) => void): (() => void) | undefined;
    readonly session: { status(sessionID: string): string | undefined };
  };
  readonly renderer?: { readonly root?: BoxNode };
  readonly storage?: {
    memory(key: string, options: { initial: TakenIds }): readonly [TakenIds, (change: (draft: TakenIds) => void) => void];
  };
}

/**
 * Whether a renderable is opencode's prompt box: a textarea whose `plainText` is a string and that
 * carries its own `getClipboardText` (the prompt component sets it on its textarea; opencode 2.5.1).
 */
function isPromptBox(node: BoxNode): boolean {
  return Object.prototype.hasOwnProperty.call(node, "getClipboardText") && isText(node.plainText);
}

/** Whether a value is a function: its own tag, realm-safe. */
const callable = (value: BoxNode["getChildren"]): value is () => readonly BoxNode[] => Object.prototype.toString.call(value).endsWith("Function]");

function childrenOf(node: BoxNode): readonly BoxNode[] {
  const read = node.getChildren;
  if (!callable(read)) return [];
  try {
    const children = read.call(node);
    // A child that is not an object (a bare string in a text node) holds no box.
    return Array.isArray(children) ? children.filter((child) => Object(child) === child) : [];
  } catch {
    return [];
  }
}

/** The one prompt box under `root`, or null: none, more than one, or a tree too large to search. */
export function findPromptBox(root: BoxNode | undefined): BoxNode | null {
  if (root === undefined || root === null) return null;
  const found: BoxNode[] = [];
  const queue: BoxNode[] = [root];
  for (let at = 0; at < queue.length; at += 1) {
    if (at >= BOX_SEARCH_MAX) return null;
    const node = queue[at];
    if (node === undefined) break;
    if (isPromptBox(node)) found.push(node);
    else queue.push(...childrenOf(node));
  }
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** The box a found node holds, or null when it is gone or unreadable. */
export function boxOf(node: BoxNode): Box | null {
  const text = node.plainText;
  if (node.isDestroyed === true || !isText(text)) return null;
  const cursor = Number.isInteger(node.cursorOffset) ? Number(node.cursorOffset) : text.length;
  return { text, cursor };
}

/** The session the TUI shows, or null on its home screen or when the router cannot be read. */
export function routeOf(api: OpencodeApi): string | null {
  try {
    const route = api.ui.router.current();
    const id = route?.sessionID;
    return route?.type === "session" && isText(id) && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/** The turn word an execution event makes for the shown session, or null for any other event. */
export function turnOfEvent(event: DataEvent | undefined, shown: string | null): { readonly kind: TurnWord["kind"]; readonly reason?: string } | null {
  if (event === undefined || shown === null || event.data?.sessionID !== shown) return null;
  switch (event.type) {
    case "session.execution.started":
      return { kind: "turn.start" };
    case "session.execution.succeeded":
      return { kind: "turn.end", reason: "succeeded" };
    case "session.execution.interrupted":
      return { kind: "turn.end", reason: "interrupted" };
    case "session.execution.failed":
      return { kind: "turn.end", reason: "failed" };
    default:
      return null;
  }
}

/** What a submit through opencode's client came to: the word for the bridge, and its detail. */
export type SubmitWord = { readonly kind: "sent" } | { readonly kind: "failed"; readonly reason: string; readonly cause: unknown };

/** The word of a submit that answered: the stored item must carry the text sent, else the id held another text. */
export function answeredWord(item: InboxItem | undefined, text: string): SubmitWord {
  const stored = item?.payload?.text;
  // The server answers an id it already holds with the item it stored, whatever the text: nothing new ran.
  if (isText(stored) && stored !== text) return { kind: "failed", reason: "replay", cause: "the message id holds another text" };
  return { kind: "sent" };
}

/** The word of a submit that threw: refused by tag is `dropped` (nothing entered), anything else `submit`. */
export function thrownWord(cause: unknown): SubmitWord {
  // opencode's client throws an `Error` carrying `_tag`; anything else has no tag and is unsure.
  const tag = cause instanceof Error && "_tag" in cause ? String(cause._tag) : "";
  const message = cause instanceof Error ? cause.message : String(cause);
  const said = tag !== "" ? `${tag}: ${message}` : cause;
  return { kind: "failed", reason: REFUSED_TAGS.has(tag) ? "dropped" : "submit", cause: said };
}

// ── The glue ────────────────────────────────────────────────────────────────────────────────────

/** A bridge's answer to one request. */
export interface Answer {
  readonly status: number;
  readonly text: string;
}

/** One request to a bridge: null for no answer in time, a refused connection, or an abort. */
export type Requester = (socket: string, method: "GET" | "POST", path: string, body: string | null, limitMs: number, signal: AbortSignal) => Promise<Answer | null>;

/** Plain HTTP over the bridge's Unix socket, with a time limit; a late answer is dropped. */
export const requestOverSocket: Requester = (socket, method, path, body, limitMs, signal) => {
  if (signal.aborted) return Promise.resolve(null);
  const answered = Promise.withResolvers<Answer | null>();
  let done = false;
  const finish = (answer: Answer | null): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (answer === null) call.destroy();
    answered.resolve(answer);
  };
  const headers: Record<string, string> = body === null ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
  const call = httpRequest({ socketPath: socket, method, path, host: HOST, headers }, (response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > ANSWER_MAX) finish(null);
      else chunks.push(chunk);
    });
    response.on("end", () => finish({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    response.on("error", () => finish(null));
  });
  const timer = setTimeout(() => finish(null), limitMs);
  const onAbort = (): void => finish(null);
  signal.addEventListener("abort", onAbort, { once: true });
  call.on("error", () => finish(null));
  call.end(body ?? undefined);
  return answered.promise;
};

/** What the part needs from its host, injected so a test can run it with no opencode process. */
export interface PartDeps {
  /** The environment: the markers, HOME and XDG_STATE_HOME, read by name in `setup`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The TUI's own pid: the process in the pane. */
  readonly pid: number;
  readonly pidStartTime: number | null;
  readonly partVersion: string | null;
  readonly cwd: string | null;
  readonly request?: Requester;
  readonly now?: () => number;
}

/** One bridge's socket and where the part stands with it. */
interface Link {
  readonly socket: string;
  part: string | null;
  state: "new" | "mine" | "not-mine" | "down" | "gone";
  retryAt: number;
  failures: number;
  /** Bumped on every hello, so an old poll loop of this link stops when a new one starts. */
  loop: number;
  greeting: boolean;
  saidDraft: number | null;
  saidTurn: number | null;
  sayingFor: string | null;
  retryWaiting: boolean;
  retries: number;
  noPid: number;
}

/** A running part: `stop` says bye to every bridge it is bound on and ends every loop and timer. */
export interface Part {
  /** Resolves when the first reading of the hook target folder is done. */
  readonly ready: Promise<void>;
  stop(): void;
}

/** Where the acted-on ids are kept. */
interface TakenStore {
  list(): readonly string[];
  keep(ids: string[]): void;
}

/** The acted-on ids: in opencode's per-plugin memory store, which a reload of this file keeps; else in this module. */
function takenStore(api: OpencodeApi): TakenStore {
  try {
    const held = api.storage?.memory("taken", { initial: { ids: [] } });
    if (Array.isArray(held) && held.length === 2) {
      const [state, set] = held;
      return {
        list: () => (Array.isArray(state.ids) ? state.ids.filter((id) => isText(id)) : []),
        keep: (ids) =>
          set((draft) => {
            draft.ids = ids;
          }),
      };
    }
  } catch {
    // No store: the module's own list below.
  }
  let ids: string[] = [];
  return { list: () => ids, keep: (next) => void (ids = next) };
}

/** Start the part: find the bridges, say hello, poll, and report the turn and the box. */
export function activate(api: OpencodeApi, deps: PartDeps): Part {
  const request = deps.request ?? requestOverSocket;
  const now = deps.now ?? Date.now;
  const stopping = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const links = new Map<string, Link>();
  const taken = takenStore(api);
  let stopped = false;
  let rescanning = false;
  let wordCount = 0;
  let turnWord: TurnWord | null = null;
  let draftWord: { readonly present: boolean; readonly seq: number } | null = null;
  let shown: string | null = null;
  let boxNode: BoxNode | null = null;
  /** When the tree was last searched for the box: a search that found none waits {@link BOX_RESEARCH_MS}. */
  let searchedAt = Number.NEGATIVE_INFINITY;

  const after = (ms: number, run: () => void): void => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) run();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };

  const send = (socket: string, method: "GET" | "POST", path: string, body: string | null, limitMs: number): Promise<Answer | null> =>
    request(socket, method, path, body, limitMs, stopping.signal).catch(() => null);

  // ── The box and the turn ──

  /** The box as it stands. `fresh`: search the tree now, as a command does; the watch searches at most once a second. */
  const readBox = (fresh: boolean): Box | null => {
    try {
      if (boxNode === null || boxNode.isDestroyed === true) {
        if (!fresh && now() - searchedAt < BOX_RESEARCH_MS) return null;
        searchedAt = now();
        boxNode = findPromptBox(api.renderer?.root);
      }
      return boxNode === null ? null : boxOf(boxNode);
    } catch {
      boxNode = null;
      return null;
    }
  };

  const nextWord = (): number => {
    wordCount += 1;
    for (const link of links.values()) link.retries = 0;
    return wordCount;
  };

  const setDraft = (present: boolean): void => {
    if (draftWord?.present !== present) draftWord = { present, seq: nextWord() };
  };

  const setTurn = (kind: TurnWord["kind"], reason?: string): void => {
    turnWord = reason === undefined ? { kind, seq: nextWord() } : { kind, reason, seq: nextWord() };
  };

  /** The turn of the shown session as opencode's store has it now: a new word for it. */
  const seedTurn = (): void => {
    if (shown === null) return;
    let running = false;
    try {
      running = api.data.session.status(shown) === "running";
    } catch {
      return;
    }
    setTurn(running ? "turn.start" : "turn.end");
  };

  // ── Saying the state words ──

  const unsaid = (link: Link, part: string): { readonly body: string; readonly took: () => void } | null => {
    const draft = draftWord;
    if (draft !== null && link.saidDraft !== draft.seq) {
      return { body: JSON.stringify({ part, kind: "draft.state", present: draft.present, seq: draft.seq }), took: () => void (link.saidDraft = draft.seq) };
    }
    const turn = turnWord;
    if (turn !== null && link.saidTurn !== turn.seq) return { body: JSON.stringify({ part, ...turn }), took: () => void (link.saidTurn = turn.seq) };
    return null;
  };

  const retryLater = (link: Link): void => {
    const wait = STATE_RETRY_MS[link.retries];
    if (wait === undefined) return;
    link.retries += 1;
    link.retryWaiting = true;
    after(wait, () => {
      link.retryWaiting = false;
      void sayState(link);
    });
  };

  async function sayState(link: Link): Promise<void> {
    const part = link.part;
    if (part === null || link.sayingFor === part || link.retryWaiting) return;
    link.sayingFor = part;
    try {
      for (let round = 0; round < SAY_ROUNDS; round += 1) {
        if (link.state !== "mine" || link.part !== part) return;
        const next = unsaid(link, part);
        if (next === null) {
          link.retries = 0;
          return;
        }
        const answer = await post(link, next.body);
        if (link.part !== part) return;
        if (stateLost(answer?.status ?? null)) {
          retryLater(link);
          return;
        }
        next.took();
      }
      if (link.state === "mine" && link.part === part && unsaid(link, part) !== null) retryLater(link);
    } finally {
      if (link.sayingFor === part) link.sayingFor = null;
    }
  }

  const sayAll = (): void => {
    for (const link of links.values()) if (link.state === "mine" && link.part !== null) void sayState(link);
  };

  // ── Hello, polls and commands ──

  async function post(link: Link, body: string): Promise<Answer | null> {
    const answer = await send(link.socket, "POST", "/v1/event", body, REQUEST_MS);
    if (answer?.status === 410) {
      link.part = null;
      link.state = "down";
      link.retryAt = 0;
      void hello(link);
    }
    return answer;
  }

  const helloText = (): string =>
    helloBody({
      harnessVersion: stringOf(api.app?.version),
      partVersion: deps.partVersion,
      session: shown,
      cwd: deps.cwd,
      pid: deps.pid,
      pidStartTime: deps.pidStartTime,
      env: deps.env,
    });

  async function hello(link: Link): Promise<void> {
    if (stopped || link.state === "gone" || link.greeting || now() < link.retryAt) return;
    link.greeting = true;
    try {
      await greet(link);
    } finally {
      link.greeting = false;
    }
  }

  async function greet(link: Link): Promise<void> {
    link.loop += 1;
    const loop = link.loop;
    const answer = await send(link.socket, "POST", "/v1/hello", helloText(), REQUEST_MS);
    if (link.loop !== loop || stopped) return;
    const parsed = answer === null ? null : parseHelloAnswer(answer.status, answer.text);
    if (parsed === null) {
      link.noPid = 0;
      down(link);
      return;
    }
    if (!parsed.mine) {
      notMine(link, loop, parsed.reason);
      return;
    }
    link.state = "mine";
    link.part = parsed.part;
    link.failures = 0;
    link.noPid = 0;
    // A new part knows no word: every state word is said again, the box first, then the turn.
    link.saidDraft = null;
    link.saidTurn = null;
    link.retries = 0;
    link.retryWaiting = false;
    const box = readBox(true);
    if (box !== null) setDraft(holdsDraft(box.text));
    if (turnWord === null) seedTurn();
    await sayState(link);
    after(0, () => void poll(link, loop));
  }

  function notMine(link: Link, loop: number, reason: string): void {
    const wait = notMineWaitMs(reason, link.noPid);
    link.state = "not-mine";
    link.part = null;
    link.retryAt = now() + wait;
    link.noPid = reason === NO_PID ? link.noPid + 1 : 0;
    if (wait >= NOT_MINE_RETRY_MS) return;
    after(wait, () => {
      if (link.loop === loop && link.state === "not-mine") void hello(link);
    });
  }

  function down(link: Link): void {
    link.state = "down";
    link.part = null;
    const wait = DOWN_RETRY_MS[Math.min(link.failures, DOWN_RETRY_MS.length - 1)] ?? 60_000;
    link.retryAt = now() + wait;
    link.failures += 1;
    after(wait, () => void hello(link));
  }

  async function poll(link: Link, loop: number): Promise<void> {
    if (link.loop !== loop || link.state !== "mine" || link.part === null) return;
    const part = link.part;
    const path = `/v1/next?part=${encodeURIComponent(part)}&wait=${String(POLL_WAIT_MS)}`;
    const answer = await send(link.socket, "GET", path, null, POLL_WAIT_MS + REQUEST_MS);
    if (link.loop !== loop || stopped) return;
    if (answer === null || answer.status >= 500) {
      down(link);
      return;
    }
    if (answer.status === 410) {
      link.part = null;
      link.state = "down";
      link.retryAt = 0;
      void hello(link);
      return;
    }
    if (answer.status === 200) {
      const command = parseCommand(answer.text);
      if (command !== null) void handleSafely(link, part, command);
    }
    after(answer.status === 429 ? 1000 : 0, () => void poll(link, loop));
  }

  /** Whether the id is new; it is remembered in the same step. */
  const firstTime = (id: string): boolean => {
    const held = taken.list();
    if (held.includes(id)) return false;
    taken.keep(remember(held, id));
    return true;
  };

  async function handleSafely(link: Link, part: string, command: Command): Promise<void> {
    try {
      await handle(link, part, command);
    } catch (cause) {
      await post(link, failedEvent(part, command.id, "error", failDetail(cause, "text" in command ? command.text : "")));
    }
  }

  async function handle(link: Link, part: string, command: Command): Promise<void> {
    if (!firstTime(command.id)) return;
    await post(link, JSON.stringify({ part, kind: "taken", cmd: command.id }));
    if (command.kind === "steer" || command.kind === "answer") {
      // Neither is declared: a steer is never routed here, and an answer belongs to no ask of this part.
      await post(link, failedEvent(part, command.id, command.kind === "steer" ? "unsupported" : "unexpected", null));
      return;
    }
    if (command.kind === "draft") {
      const box = readBox(true);
      await post(link, box === null ? failedEvent(part, command.id, "no-box", null) : draftEvent(part, command.id, box));
      return;
    }
    if (command.kind === "mail" && command.overDraft !== true) {
      // Another agent's words never go in over the person's draft: the box is read right before the
      // submit, and a draft, or a box that cannot be read, sends the message back with nothing submitted.
      const box = readBox(true);
      if (box === null || holdsDraft(box.text)) {
        if (box !== null) {
          setDraft(true);
          sayAll();
        }
        await post(link, failedEvent(part, command.id, "draft", null));
        return;
      }
    }
    // The session the TUI shows now: a switch since the hello moves the send with the person's view.
    const sessionID = routeOf(api);
    if (sessionID === null) {
      // The home screen: nothing was submitted, so the bridge may run the screen road once.
      await post(link, failedEvent(part, command.id, "dropped", "no session is shown"));
      return;
    }
    let word: SubmitWord;
    try {
      // Always its own turn (`queue`): opencode's default, steer, would merge it into a running turn.
      const item = await api.client.session.prompt({ sessionID, id: messageIdOf(command.id), text: command.text, delivery: "queue" });
      word = answeredWord(item, command.text);
    } catch (cause) {
      word = thrownWord(cause);
    }
    await post(link, word.kind === "sent" ? JSON.stringify({ part, kind: "sent", cmd: command.id }) : failedEvent(part, command.id, word.reason, failDetail(word.cause, command.text)));
  }

  // ── Finding the bridges ──

  async function rescan(): Promise<void> {
    if (rescanning || stopped) return;
    rescanning = true;
    try {
      const dir = targetsDir(deps.env.HOME, deps.env.XDG_STATE_HOME);
      if (dir === null) return;
      let names: string[] = [];
      try {
        names = readdirSync(dir).filter(isTargetFile).slice(0, TARGETS_MAX);
      } catch {
        names = [];
      }
      const sockets = new Set<string>();
      for (const name of names) {
        let text = "";
        try {
          text = readFileSync(`${dir}/${name}`, "utf8");
        } catch {
          text = "";
        }
        const socket = socketOfTarget(text);
        if (socket !== null) sockets.add(socket);
      }
      for (const [socket, link] of links) {
        if (sockets.has(socket)) continue;
        link.state = "gone";
        link.loop += 1;
        links.delete(socket);
      }
      await Promise.all(
        [...sockets].map((socket) => {
          const link = links.get(socket) ?? { socket, part: null, state: "new", retryAt: 0, failures: 0, loop: 0, greeting: false, saidDraft: null, saidTurn: null, sayingFor: null, retryWaiting: false, retries: 0, noPid: 0 };
          links.set(socket, link);
          return link.state === "mine" ? Promise.resolve() : hello(link);
        }),
      );
    } finally {
      rescanning = false;
    }
  }

  // ── Watching the route and the box ──

  const watch = (): void => {
    const route = routeOf(api);
    if (route !== shown) {
      shown = route;
      boxNode = null;
      searchedAt = Number.NEGATIVE_INFINITY;
      seedTurn();
    }
    const box = readBox(false);
    if (box !== null) setDraft(holdsDraft(box.text));
    sayAll();
    after(WATCH_MS, watch);
  };

  const unlisten = (() => {
    try {
      return api.data.listen((event) => {
        const turn = turnOfEvent(event.details, shown);
        if (turn === null) return;
        setTurn(turn.kind, turn.reason);
        sayAll();
      });
    } catch {
      return undefined;
    }
  })();

  shown = routeOf(api);
  seedTurn();
  const ready = rescan();
  after(WATCH_MS, watch);
  const tick = (): void => {
    void rescan();
    after(RESCAN_MS, tick);
  };
  after(RESCAN_MS, tick);

  return {
    ready,
    stop(): void {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (unlisten !== undefined) {
        try {
          unlisten();
        } catch {
          // The data stream may already be gone with the TUI.
        }
      }
      // The pane falls back to the screen road at once; the polls end with the abort below.
      for (const link of links.values()) {
        if (link.state === "mine" && link.part !== null) void request(link.socket, "POST", "/v1/event", JSON.stringify({ part: link.part, kind: "bye" }), REQUEST_MS, new AbortController().signal).catch(() => null);
        link.state = "gone";
        link.loop += 1;
      }
      stopping.abort();
    },
  };
}

/** This file's own version, from the linker's first line; null for a copy with no marker. */
function ownVersion(): string | null {
  try {
    return versionOfMarker(readFileSync(decodeURIComponent(new URL(import.meta.url).pathname), "utf8"));
  } catch {
    return null;
  }
}

/** This TUI's start time, where `/proc` has it (Linux); the bridge reads it itself elsewhere. */
function ownStart(): number | null {
  try {
    return startOfStat(readFileSync("/proc/self/stat", "utf8"));
  } catch {
    return null;
  }
}

/** opencode's entry: runs once in each TUI process, and again after the file changes. */
function setup(api: OpencodeApi): () => void {
  const part = activate(api, {
    env: {
      HOME: process.env.HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      TMUX_PANE: process.env.TMUX_PANE,
      TMUX: process.env.TMUX,
      TERN_PANE: process.env.TERN_PANE,
      TERN_PANE_SOCKET: process.env.TERN_PANE_SOCKET,
      ZELLIJ_PANE_ID: process.env.ZELLIJ_PANE_ID,
      ZELLIJ_SESSION_NAME: process.env.ZELLIJ_SESSION_NAME,
      HERDR_PANE_ID: process.env.HERDR_PANE_ID,
      HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
      HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
      HC_TERMINAL_SOCKET: process.env.HC_TERMINAL_SOCKET,
      REX_BLOCK: process.env.REX_BLOCK,
      REX_SERVER: process.env.REX_SERVER,
    },
    pid: process.pid,
    pidStartTime: ownStart(),
    partVersion: ownVersion(),
    cwd: null,
  });
  return () => part.stop();
}

export default { id: PLUGIN_ID, setup };
