import { readdir, readFile } from "node:fs/promises";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

// Collie's pi part (M99, ADR 0140): one self-contained file that runs inside pi through pi's own
// extension point and speaks Collie's inside wire, version 1 (`bridge/inside/WIRE.md` in the Collie
// repository), to every Collie bridge on this machine. The bridge listens; this part dials.
//
// It says hello to each bridge it finds in the hook target folder, long-polls each one that answers
// "mine" for one command at a time, submits a phone prompt or a WalkyTalky message into the live
// session as the person's own words (`pi.sendUserMessage`), answers a draft question with the editor's
// text, and reports the turn (`turn.start`, `turn.end`) and whether the editor holds a draft
// (`draft.state`). Never the text of a turn or a draft, except as the answer to a draft question.
//
// What it never does (ADR 0140, decision 10): call a model, start a process, write a file, or read a
// key, a credential or an `.env` file. Its environment reads are the pane marker variables, `HOME`
// and `XDG_STATE_HOME`. `guard.spec.ts` beside it reads this file for those names.
//
// What pi taught the fork's inbox (ADR 0141), kept here:
//  - A submit always passes `deliverAs`. pi ignores it when idle and starts a turn, and needs it while a
//    turn runs, so a turn that starts between a check and the call still queues instead of throwing.
//    `expandPromptTemplates: false` keeps the text a plain user message: it never runs a command.
//  - `sendUserMessage` does not touch the editor, so a draft the person left there stays.
//  - It runs in pi's interactive terminal UI only. `pi --mode rpc` also sets `hasUI`, so the mode is
//    checked too. `--print` and `--mode json` have no person at a desk and no pane to bind.
//  - `/new`, `/resume`, `/fork` and `/reload` tear this runtime down (`session_shutdown`) and start a
//    fresh one in the same process (`session_start`). The old runtime stops every loop, timer and
//    request at once, so it never answers a 410 with a hello of its own; the new runtime's hello
//    replaces its part. Only a real quit says `bye`. The ids acted on live on `globalThis`, which a
//    reload keeps, so a command reaches pi once across a reload too.
//
// pi has no editor-change event. The part reads the editor right after each key the person types (on
// the next tick, once the editor took the key) and every two seconds as a backstop.
//
// SELF-CONTAINED by design: `collie harness link pi` writes this one file, after Collie's marker line,
// to `~/.pi/agent/extensions/collie-inside.ts`, where pi loads it with node's own modules only.

/** The wire version this part speaks. */
export const WIRE_VERSION = 1;
/** How this part names its program on the wire. An open word: the bridge only logs it. */
export const HARNESS = "pi";
/**
 * What this part can do. `steer`: pi's `deliverAs: "steer"` joins the running turn (after the tool
 * calls in flight, before the next model request). No asks: pi shows no permission dialog of its own.
 */
export const CAPABILITIES = ["send", "steer", "mail", "draft", "draft.state", "wake"] as const;
/** The ask kinds this part answers: none. */
export const ASK_KINDS: readonly string[] = [];

/** The multiplexer marker variables, the ones Collie's hook emitter reads. The test holds this list to the bridge's. */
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

/** Every environment variable this part may read: the markers, `HOME` and `XDG_STATE_HOME`. */
export type EnvName = (typeof MARKER_NAMES)[number] | "HOME" | "XDG_STATE_HOME";

/** The longest a "not mine" answer is left alone, or until the next session start. */
export const NOT_MINE_RETRY_MS = 5 * 60_000;
/** The reason a bridge gives when it cannot place a hello by its pid yet. */
export const NO_PID = "no-pid";
/** Where a bridge answered `no-pid`, the waits before the next hello, one per answer in a row. */
export const NO_PID_RETRY_MS = [1000, 3000, 10_000, 30_000] as const;
/** A bridge that did not answer is tried again after these waits, the last one repeating. */
export const DOWN_RETRY_MS = [1000, 5000, 30_000, 60_000] as const;
/** After a state word's post failed (no answer in time, a 429, a 5xx), the waits before it is said again. */
export const STATE_RETRY_MS = [1000, 5000, 15_000] as const;
/** How often the hook target folder is read again for a bridge that started later. */
export const RESCAN_MS = 60_000;
/** How often the editor is read when no key came. */
export const DRAFT_POLL_MS = 2000;
/** How long one poll asks the bridge to wait. The bridge's own limit is 25 s. */
export const POLL_WAIT_MS = 25_000;
/** The time limit of one hello or event post. A bridge that does not answer in it counts as down. */
export const REQUEST_MS = 5000;
/** The time limit of the `bye` a quit says: pi waits for it, so it is short. */
export const BYE_MS = 1000;
/** How many command ids are remembered as acted on, newest kept. */
export const TAKEN_KEEP = 64;
/** The most hook target files read. */
export const TARGETS_MAX = 32;
/** The longest draft reported; a longer one is a failure, never cut. */
export const DRAFT_MAX = 32 * 1024;
/** The longest command text acted on. */
export const COMMAND_TEXT_MAX = 48 * 1024;
/** The longest answer body read from a bridge. */
const ANSWER_MAX = 64 * 1024;
/** The longest `detail` a `failed` carries. */
export const FAIL_DETAIL_MAX = 160;
/** The most posts one saying makes before it hands the rest to the retry ladder. */
const SAY_ROUNDS = 4;

/** A hook target file's name: 16 hex characters and `.json`. */
const TARGET_FILE = /^[0-9a-f]{16}\.json$/u;
/** A part id the bridge mints. */
const PART_ID = /^[A-Za-z0-9_-]{16,64}$/u;
/** A command id. */
const COMMAND_ID = /^[A-Za-z0-9_-]{8,64}$/u;

// ── Reading JSON ─────────────────────────────────────────────────────────────────────────────────
// The one parse boundary: a bridge's answer and a hook target file. Narrowed by each value's own
// primitive tag, which a parsed document cannot spoof.

/** Any value JSON can carry. */
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
/** A JSON object. */
interface JsonObject {
  readonly [key: string]: JsonValue | undefined;
}

const tagOf = (value: JsonValue | undefined): string => Object.prototype.toString.call(value);
const isObject = (value: JsonValue | undefined): value is JsonObject => tagOf(value) === "[object Object]";
const isString = (value: JsonValue | undefined): value is string => tagOf(value) === "[object String]";
const isNumber = (value: JsonValue | undefined): value is number => tagOf(value) === "[object Number]" && Number.isFinite(value);

/** The object a JSON text holds, or null for anything else. Never throws. */
export function objectOf(text: string): JsonObject | null {
  try {
    const value: JsonValue = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const stringOf = (value: JsonValue | undefined): string | null => (isString(value) ? value : null);
const numberOf = (value: JsonValue | undefined): number | null => (isNumber(value) ? value : null);

// ── Finding the bridges ──────────────────────────────────────────────────────────────────────────

/** The hook target folder: `$XDG_STATE_HOME/collie/hook-targets`, else `~/.local/state/collie/hook-targets`. */
export function targetsDir(home: string | undefined, xdgStateHome: string | undefined): string | null {
  const xdg = xdgStateHome?.trim() ?? "";
  if (xdg.startsWith("/")) return `${xdg}/collie/hook-targets`;
  const base = home?.trim() ?? "";
  return base.startsWith("/") ? `${base}/.local/state/collie/hook-targets` : null;
}

/** The socket a hook target file names for this wire version, or null (no wire, another version, bad file). */
export function socketOfTarget(text: string): string | null {
  const row = objectOf(text);
  if (row === null || numberOf(row.schemaVersion) !== 1) return null;
  const inside = row.inside;
  if (!isObject(inside) || numberOf(inside.wire) !== WIRE_VERSION) return null;
  const socket = stringOf(inside.socket);
  return socket !== null && socket.startsWith("/") && socket.length <= 1024 ? socket : null;
}

/** The pid and its start time out of `/proc/self/stat`: field 1 and field 22, read after the LAST `)`. */
export function selfOfStat(text: string): { pid: number; start: number } | null {
  const open = text.indexOf(" (");
  const close = text.lastIndexOf(")");
  if (open <= 0 || close < open) return null;
  const pidText = text.slice(0, open).trim();
  const startText = text.slice(close + 1).trim().split(/\s+/u)[19];
  if (!/^\d{1,10}$/u.test(pidText) || startText === undefined || !/^\d+$/u.test(startText)) return null;
  const pid = Number(pidText);
  return pid > 0 ? { pid, start: Number(startText) } : null;
}

/** The part version out of the marker line Collie writes first, `// collie-inside part pi <version>`, or null. */
export function versionOfMarker(text: string): string | null {
  const first = text.split("\n", 1)[0] ?? "";
  const found = /^\/\/ collie-inside part pi (\S{1,64})\s*$/u.exec(first);
  return found?.[1] ?? null;
}

// ── Speaking the wire ────────────────────────────────────────────────────────────────────────────

/** What a hello says, before it is written. */
export interface HelloFacts {
  readonly partVersion: string | null;
  readonly session: string | null;
  readonly cwd: string | null;
  readonly pid: number;
  readonly pidStartTime: number | null;
  readonly env: Readonly<Partial<Record<EnvName, string>>>;
}

/** The hello body. Only marker variables that hold a value go out. */
export function helloBody(facts: HelloFacts): string {
  const env: Partial<Record<EnvName, string>> = {};
  for (const name of MARKER_NAMES) {
    const value = facts.env[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return JSON.stringify({
    wire: WIRE_VERSION,
    harness: HARNESS,
    harnessVersion: null,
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

/** A command from `next`. */
export type Command =
  | { readonly id: string; readonly kind: "prompt" | "steer"; readonly text: string }
  /** `overDraft`: the person chose Deliver now, so the editor is not read and the draft stays. */
  | { readonly id: string; readonly kind: "mail"; readonly text: string; readonly overDraft: boolean }
  | { readonly id: string; readonly kind: "answer" }
  | { readonly id: string; readonly kind: "draft" };

/** A command body, or null for anything that is not a well-formed command of this wire. */
export function parseCommand(text: string): Command | null {
  const row = objectOf(text);
  if (row === null || numberOf(row.wire) !== WIRE_VERSION) return null;
  const id = stringOf(row.id);
  if (id === null || !COMMAND_ID.test(id)) return null;
  const kind = stringOf(row.kind);
  if (kind === "prompt" || kind === "steer" || kind === "mail") {
    const body = stringOf(row.text);
    if (body === null || body.length === 0 || body.length > COMMAND_TEXT_MAX) return null;
    // Only a literal `true` is the person's choice; anything else is a mail a draft sends back.
    return kind === "mail" ? { id, kind, text: body, overDraft: row.overDraft === true } : { id, kind, text: body };
  }
  if (kind === "answer" || kind === "draft") return { id, kind };
  return null;
}

/** The reason a `mail` is refused with when the editor holds a draft, or cannot be read: nothing was submitted. */
export const DRAFT_REFUSAL = "draft";

/** The window a detail is checked against the text with: no run of this many characters of the text may be in it. */
const TEXT_WINDOW = 12;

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

/**
 * The plain-words detail of a `failed`: an error's class and message in one line, capped at
 * {@link FAIL_DETAIL_MAX}. Never the command's text: the line is cut where any run of it starts, and
 * says so. Null for nothing to say.
 */
export function failDetail(cause: unknown, text: string): string | null {
  const isError = cause instanceof Error;
  const name = isError ? cause.name : Object.prototype.toString.call(cause) === "[object String]" ? "" : "Error";
  const said = isError ? cause.message : name === "" ? String(cause) : "";
  const line = (name !== "" && said !== "" ? `${name}: ${said}` : name !== "" ? name : said)
    .slice(0, FAIL_DETAIL_MAX * 2)
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (line === "") return null;
  const at = textAt(line, text);
  if (at === -1) return line.slice(0, FAIL_DETAIL_MAX);
  const kept = line.slice(0, at).trim();
  return `${kept === "" ? "" : `${kept} `}(text not shown)`.slice(0, FAIL_DETAIL_MAX);
}

/** The `failed` event of a command, with its reason and, when there is one, its detail. */
export function failedEvent(part: string, cmd: string, reason: string, detail: string | null): string {
  return JSON.stringify(detail === null ? { part, kind: "failed", cmd, reason } : { part, kind: "failed", cmd, reason, detail });
}

/** The event a draft question is answered with: the editor as it stands, or a failure past the cap. pi names no caret. */
export function draftEvent(part: string, cmd: string, text: string): string {
  if (text.length > DRAFT_MAX) return failedEvent(part, cmd, "too-long", null);
  return JSON.stringify({ part, kind: "draft", cmd, text, caret: null });
}

/** The main turn as the part last saw it, with the count of the word that said so. */
export interface TurnWord {
  readonly kind: "turn.start" | "turn.end";
  readonly reason: string | null;
  readonly seq: number;
}

/** The event of a turn word. pi names no turn id. */
export function turnEvent(part: string, word: TurnWord): string {
  return JSON.stringify(word.reason === null ? { part, kind: word.kind, seq: word.seq } : { part, kind: word.kind, reason: word.reason, seq: word.seq });
}

/** The event that says whether the editor holds a draft: the boolean only, never the text. */
export function draftStateEvent(part: string, present: boolean, seq: number): string {
  return JSON.stringify({ part, kind: "draft.state", present, seq });
}

/** Whether a state word's post failed and is to be said again: no answer in time, a 429, a 5xx. */
export function stateLost(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

/** How long a "not mine" answer is left alone: the `no-pid` ladder, else five minutes. */
export function notMineWaitMs(reason: string, noPidAnswers: number): number {
  return reason === NO_PID ? (NO_PID_RETRY_MS[noPidAnswers] ?? NOT_MINE_RETRY_MS) : NOT_MINE_RETRY_MS;
}

// ── The machine: pi, the socket and the clock ───────────────────────────────────────────────────

/** The part of pi's extension context this part reads. */
export interface PiContext {
  readonly hasUI?: boolean;
  readonly mode?: string;
  readonly cwd?: string;
  isIdle?(): boolean;
  readonly ui?: {
    getEditorText?(): string;
    onTerminalInput?(handler: (data: string) => undefined): () => void;
  };
  readonly sessionManager?: { getSessionId?(): string };
}

/** A pi event's payload, as far as this part reads it. */
export interface PiEvent {
  readonly reason?: string;
  readonly aborted?: boolean;
}

/** The pi events this part listens to. */
export type PiEventName = "session_start" | "session_shutdown" | "agent_start" | "agent_settled";

/** How a submit enters pi: queued behind the running turn, or into it. */
export interface SubmitOptions {
  readonly deliverAs: "followUp" | "steer";
  readonly expandPromptTemplates: false;
}

/** The part of pi's extension API this part uses. pi awaits a promise a handler returns. */
export interface PiApi {
  on(event: PiEventName, handler: (event: PiEvent | undefined, ctx: PiContext | undefined) => Promise<void> | undefined): void;
  sendUserMessage(text: string, options: SubmitOptions): Promise<void> | void;
}

/** One answer of a bridge. */
export interface Answer {
  readonly status: number;
  readonly text: string;
}

/** One request on the wire, and its cancel. */
export interface Call {
  readonly answer: Promise<Answer | null>;
  cancel(): void;
}

/** What the part reads and dials. Production uses node's own; a test passes its own. */
export interface Sys {
  env(name: EnvName): string | undefined;
  readonly pid: number;
  readText(path: string): Promise<string | null>;
  listDir(dir: string): Promise<string[]>;
  call(socket: string, method: "GET" | "POST", path: string, body: string | null, limitMs: number): Call;
}

/** One HTTP request over a Unix socket with a time limit. The answer is null for no answer in time, a refused connection, or a cancel. */
export function callSocket(socket: string, method: "GET" | "POST", path: string, body: string | null, limitMs: number): Call {
  let stopCall: (() => void) | null = null;
  const answer = new Promise<Answer | null>((resolve) => {
    let done = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const headers: Record<string, string> = body === null ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
    const req = request({ socketPath: socket, method, path, headers, agent: false });
    const finish = (value: Answer | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (value === null) req.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), limitMs);
    stopCall = () => finish(null);
    req.on("error", () => finish(null));
    req.on("response", (res) => {
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > ANSWER_MAX) finish(null);
        else chunks.push(chunk);
      });
      res.on("error", () => finish(null));
      res.on("end", () => finish({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.end(body ?? undefined);
  });
  return { answer, cancel: () => stopCall?.() };
}

/** The machine as node gives it, with the environment read through `env`. */
export function nodeSys(env: (name: EnvName) => string | undefined, pid: number): Sys {
  return {
    env,
    pid,
    readText: (path) => readFile(path, "utf8").catch(() => null),
    listDir: (dir) => readdir(dir).catch(() => []),
    call: callSocket,
  };
}

/** What outlives one runtime of the part: the ids acted on, and the newest runtime's number. */
export interface Shared {
  acted: string[];
  runtime: number;
}

declare global {
  var __collieInsidePi: Shared | undefined;
}

function sharedStore(): Shared {
  globalThis.__collieInsidePi ??= { acted: [], runtime: 0 };
  return globalThis.__collieInsidePi;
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

/** Only pi's interactive terminal UI: `--mode rpc` also sets `hasUI`. */
function interactive(ctx: PiContext | undefined): ctx is PiContext {
  return ctx?.hasUI === true && (ctx.mode === undefined || ctx.mode === "tui");
}

/**
 * Hook pi's events. Nothing runs until a `session_start` in the interactive UI. `sys` is node's own in
 * production; `shared` defaults to the store on `globalThis`, which a reload keeps.
 */
export function activate(pi: PiApi, sys: Sys, shared: Shared = sharedStore()): void {
  let ctx: PiContext | null = null;
  let runtime = -1;
  let stopped = false;
  const links = new Map<string, Link>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const calls = new Set<Call>();
  let unsubscribe: (() => void) | null = null;
  let rescanning = false;
  let wordCount = 0;
  let turnWord: TurnWord | null = null;
  let draftWord: { readonly present: boolean; readonly seq: number } | null = null;
  let partVersion: string | null = null;

  const live = (): boolean => !stopped && ctx !== null && shared.runtime === runtime;

  /** A timer of this runtime: cleared at its end, and a no-op once a newer runtime started. */
  const after = (ms: number, run: () => void): void => {
    if (!live()) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (live()) run();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };

  /** One request of this runtime, cancelled at its end. */
  const send = async (socket: string, method: "GET" | "POST", path: string, body: string | null, limitMs: number): Promise<Answer | null> => {
    if (!live()) return null;
    const call = sys.call(socket, method, path, body, limitMs);
    calls.add(call);
    try {
      return await call.answer;
    } finally {
      calls.delete(call);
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

  /** The editor's text, or null when it cannot be read. */
  const editorText = (): string | null => {
    try {
      const text = ctx?.ui?.getEditorText?.();
      return text === undefined ? null : text;
    } catch {
      return null;
    }
  };

  /** Read the editor and say a flip. */
  const checkDraft = (): void => {
    const text = editorText();
    if (text === null) return;
    setDraft(text.length > 0);
    sayAll();
  };

  const draftLoop = (): void => {
    checkDraft();
    after(DRAFT_POLL_MS, draftLoop);
  };

  const unsaid = (link: Link, part: string): { readonly body: string; readonly took: () => void } | null => {
    const draft = draftWord;
    if (draft !== null && link.saidDraft !== draft.seq) return { body: draftStateEvent(part, draft.present, draft.seq), took: () => void (link.saidDraft = draft.seq) };
    const turn = turnWord;
    if (turn !== null && link.saidTurn !== turn.seq) return { body: turnEvent(part, turn), took: () => void (link.saidTurn = turn.seq) };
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

  /** Say the state words this link's bridge has not taken, one post at a time. Never throws. */
  const sayState = async (link: Link): Promise<void> => {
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
  };

  const sayAll = (): void => {
    for (const link of links.values()) if (link.state === "mine" && link.part !== null) void sayState(link);
  };

  /** Post one event; a 410 means the bridge forgot the part, so the link says hello again. */
  const post = async (link: Link, body: string, limitMs: number = REQUEST_MS): Promise<Answer | null> => {
    const answer = await send(link.socket, "POST", "/v1/event", body, limitMs);
    if (answer?.status === 410 && live()) {
      link.part = null;
      link.state = "down";
      link.retryAt = 0;
      void hello(link);
    }
    return answer;
  };

  const helloText = async (): Promise<string> => {
    const self = selfOfStat((await sys.readText("/proc/self/stat")) ?? "");
    const env: Partial<Record<EnvName, string>> = {};
    for (const name of MARKER_NAMES) {
      const value = sys.env(name);
      if (value !== undefined) env[name] = value;
    }
    let session: string | null = null;
    try {
      session = ctx?.sessionManager?.getSessionId?.() ?? null;
    } catch {
      session = null;
    }
    return helloBody({ partVersion, session, cwd: ctx?.cwd ?? null, pid: sys.pid, pidStartTime: self !== null && self.pid === sys.pid ? self.start : null, env });
  };

  const hello = async (link: Link): Promise<void> => {
    if (!live() || link.state === "gone" || link.greeting || Date.now() < link.retryAt) return;
    link.greeting = true;
    try {
      await greet(link);
    } finally {
      link.greeting = false;
    }
  };

  const greet = async (link: Link): Promise<void> => {
    link.loop += 1;
    const loop = link.loop;
    const body = await helloText();
    if (link.loop !== loop) return;
    const answer = await send(link.socket, "POST", "/v1/hello", body, REQUEST_MS);
    if (link.loop !== loop || !live()) return;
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
    // A new part knows no word: every state word is said again, the editor first, then the turn.
    link.saidDraft = null;
    link.saidTurn = null;
    link.retries = 0;
    link.retryWaiting = false;
    const text = editorText();
    if (text !== null) setDraft(text.length > 0);
    await sayState(link);
    after(0, () => void poll(link, loop));
  };

  const notMine = (link: Link, loop: number, reason: string): void => {
    const wait = notMineWaitMs(reason, link.noPid);
    link.state = "not-mine";
    link.part = null;
    link.retryAt = Date.now() + wait;
    link.noPid = reason === NO_PID ? link.noPid + 1 : 0;
    if (wait >= NOT_MINE_RETRY_MS) return;
    after(wait, () => {
      if (link.loop === loop && link.state === "not-mine") void hello(link);
    });
  };

  const down = (link: Link): void => {
    link.state = "down";
    link.part = null;
    const wait = DOWN_RETRY_MS[Math.min(link.failures, DOWN_RETRY_MS.length - 1)] ?? 60_000;
    link.retryAt = Date.now() + wait;
    link.failures += 1;
    after(wait, () => void hello(link));
  };

  /** One long poll of a link, then the next. A newer hello on the link ends this loop. */
  const poll = async (link: Link, loop: number): Promise<void> => {
    if (link.loop !== loop || link.state !== "mine" || link.part === null) return;
    const part = link.part;
    const answer = await send(link.socket, "GET", `/v1/next?part=${encodeURIComponent(part)}&wait=${String(POLL_WAIT_MS)}`, null, POLL_WAIT_MS + REQUEST_MS);
    if (link.loop !== loop || !live()) return;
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
  };

  /** Whether the id is new; remembered in the same step, in the store a reload keeps. */
  const firstTime = (id: string): boolean => {
    if (shared.acted.includes(id)) return false;
    shared.acted = [...shared.acted, id].slice(-TAKEN_KEEP);
    return true;
  };

  const handleSafely = async (link: Link, part: string, command: Command): Promise<void> => {
    try {
      await handle(link, part, command);
    } catch (cause) {
      await post(link, failedEvent(part, command.id, "error", failDetail(cause, "text" in command ? command.text : "")));
    }
  };

  /** Act on one command, once. */
  const handle = async (link: Link, part: string, command: Command): Promise<void> => {
    if (!firstTime(command.id)) return;
    await post(link, JSON.stringify({ part, kind: "taken", cmd: command.id }));
    if (command.kind === "answer") {
      await post(link, failedEvent(part, command.id, "unexpected", null));
      return;
    }
    if (command.kind === "draft") {
      const text = editorText();
      await post(link, text === null ? failedEvent(part, command.id, "error", "the editor cannot be read") : draftEvent(part, command.id, text));
      return;
    }
    if (command.kind === "mail" && !command.overDraft) {
      // Another agent's words never go in over the person's draft: the editor is read right before the
      // submit, and a draft, or an editor that cannot be read, sends the message back with nothing
      // submitted. Deliver now (`overDraft`) is the person's own choice: the editor is not read.
      const text = editorText();
      if (text === null || text.length > 0) {
        if (text !== null) {
          setDraft(true);
          sayAll();
        }
        await post(link, failedEvent(part, command.id, DRAFT_REFUSAL, null));
        return;
      }
    }
    // As the person's own words. Only the submit is inside the try: a fault after it must never read
    // as a submit that failed.
    try {
      await pi.sendUserMessage(command.text, { deliverAs: command.kind === "steer" ? "steer" : "followUp", expandPromptTemplates: false });
    } catch (cause) {
      // pi promises nothing about a submit that threw: the bridge reads it as "may have arrived".
      await post(link, failedEvent(part, command.id, "submit", failDetail(cause, command.text)));
      return;
    }
    await post(link, JSON.stringify({ part, kind: "sent", cmd: command.id }));
  };

  /** Read the hook target folder and say hello to every bridge not linked yet, or due again. */
  const rescan = async (): Promise<void> => {
    if (rescanning || !live()) return;
    rescanning = true;
    try {
      const dir = targetsDir(sys.env("HOME"), sys.env("XDG_STATE_HOME"));
      if (dir === null) return;
      const names = (await sys.listDir(dir)).filter((name) => TARGET_FILE.test(name)).toSorted().slice(0, TARGETS_MAX);
      const sockets = new Set<string>();
      for (const name of names) {
        const socket = socketOfTarget((await sys.readText(`${dir}/${name}`)) ?? "");
        if (socket !== null) sockets.add(socket);
      }
      if (!live()) return;
      for (const [socket, link] of links) {
        if (sockets.has(socket)) continue;
        link.state = "gone";
        link.loop += 1;
        links.delete(socket);
      }
      for (const socket of sockets) {
        const link = links.get(socket) ?? { socket, part: null, state: "new", retryAt: 0, failures: 0, loop: 0, greeting: false, saidDraft: null, saidTurn: null, sayingFor: null, retryWaiting: false, retries: 0, noPid: 0 };
        links.set(socket, link);
        if (link.state !== "mine") await hello(link);
      }
    } finally {
      rescanning = false;
    }
  };

  const rescanLoop = (): void => {
    void rescan();
    after(RESCAN_MS, rescanLoop);
  };

  /** End this runtime: every loop, timer and request stops, and no link answers a 410 again. */
  const stop = (): void => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const call of calls) call.cancel();
    calls.clear();
    for (const link of links.values()) {
      link.state = "gone";
      link.loop += 1;
    }
    try {
      unsubscribe?.();
    } catch {
      // pi tore the UI down first.
    }
    unsubscribe = null;
  };

  /** Read this file's marker for the part version, then start the editor read and the rescan. */
  const begin = async (own: string | null): Promise<void> => {
    const text = own === null ? null : await sys.readText(own);
    partVersion = text === null ? null : versionOfMarker(text);
    draftLoop();
    rescanLoop();
  };

  pi.on("session_start", (_event, next) => {
    try {
      if (!interactive(next) || stopped) return undefined;
      ctx = next;
      shared.runtime += 1;
      runtime = shared.runtime;
      // A reload mid turn: the turn is said as pi has it now, so a send during it is still held.
      if (turnWord === null && next.isIdle !== undefined) turnWord = { kind: next.isIdle() ? "turn.end" : "turn.start", reason: null, seq: nextWord() };
      const own = (() => {
        try {
          return fileURLToPath(import.meta.url);
        } catch {
          return null;
        }
      })();
      for (const link of links.values()) {
        link.retryAt = 0;
        link.noPid = 0;
      }
      unsubscribe = next.ui?.onTerminalInput?.(() => {
        // The editor takes the key after this handler: it is read on the next tick.
        after(0, checkDraft);
        return undefined;
      }) ?? null;
      void begin(own);
    } catch {
      // A part that cannot start leaves pi as it is: Collie keeps the screen path.
    }
    return undefined;
  });

  pi.on("session_shutdown", (event) => {
    if (ctx === null || stopped) return undefined;
    const bound = [...links.values()].filter((link) => link.state === "mine" && link.part !== null);
    // Only a quit ends the program; `/new`, `/resume`, `/fork` and `/reload` hand the pane to the next
    // runtime, whose hello replaces this part.
    const bye = event?.reason === "quit" ? bound.map((link) => send(link.socket, "POST", "/v1/event", JSON.stringify({ part: link.part, kind: "bye" }), BYE_MS)) : [];
    if (bye.length === 0) {
      stop();
      return undefined;
    }
    return Promise.all(bye).then(
      () => stop(),
      () => stop(),
    );
  });

  pi.on("agent_start", () => {
    if (!live()) return undefined;
    turnWord = { kind: "turn.start", reason: null, seq: nextWord() };
    sayAll();
    after(0, checkDraft);
    return undefined;
  });

  // `agent_settled`, not `agent_end`: pi settles once no retry, compaction or queued follow-up will
  // run, which is when the person can type again and a held message may go.
  pi.on("agent_settled", (event) => {
    if (!live()) return undefined;
    turnWord = { kind: "turn.end", reason: event?.aborted === true ? "aborted" : "completed", seq: nextWord() };
    sayAll();
    after(0, checkDraft);
    return undefined;
  });
}

export default function collieInside(pi: PiApi): void {
  activate(pi, nodeSys((name) => process.env[name], process.pid));
}
