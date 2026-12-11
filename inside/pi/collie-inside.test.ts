import { describe, expect, test } from "bun:test";

import { MARKER_ENV_NAMES } from "../../bridge/beacon/env-markers.ts";
import {
  activate,
  CAPABILITIES,
  failDetail,
  MARKER_NAMES,
  parseCommand,
  selfOfStat,
  socketOfTarget,
  targetsDir,
  versionOfMarker,
  type Answer,
  type Call,
  type EnvName,
  type PiApi,
  type PiContext,
  type PiEvent,
  type PiEventName,
  type Shared,
  type SubmitOptions,
  type Sys,
} from "./collie-inside.ts";

const PART = "part-0123456789abcdef";
const SOCKET = "/s/inside/sock";
const TARGET = JSON.stringify({ schemaVersion: 1, inside: { wire: 1, socket: SOCKET } });

type Handler = (event: PiEvent | undefined, ctx: PiContext | undefined) => Promise<void> | undefined;

/** A pi that records what the part asked of it. */
class FakePi implements PiApi {
  readonly handlers = new Map<PiEventName, Handler[]>();
  readonly sent: { text: string; options: SubmitOptions }[] = [];
  fail: Error | null = null;
  on(event: PiEventName, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  sendUserMessage(text: string, options: SubmitOptions): void {
    if (this.fail !== null) throw this.fail;
    this.sent.push({ text, options });
  }
  emit(event: PiEventName, payload?: PiEvent, ctx?: PiContext): Promise<void> {
    return Promise.all((this.handlers.get(event) ?? []).map((handler) => handler(payload, ctx))).then(() => undefined);
  }
}

/** The editor and the terminal input of a fake pi session. */
class Desk {
  editor = "";
  idle = true;
  input: ((data: string) => undefined) | null = null;
  ctx(mode = "tui"): PiContext {
    return {
      hasUI: true,
      mode,
      cwd: "/work",
      isIdle: () => this.idle,
      ui: {
        getEditorText: () => this.editor,
        onTerminalInput: (handler) => {
          this.input = handler;
          return () => {
            this.input = null;
          };
        },
      },
      sessionManager: { getSessionId: () => "sess-1" },
    };
  }
}

interface Posted {
  readonly [key: string]: string | number | boolean | null | undefined;
}

/** A bridge in memory: it answers hello, keeps events and hands out queued commands to the poll. */
class FakeBridge {
  hellos: string[] = [];
  events: Posted[] = [];
  calls = 0;
  helloAnswers: Answer[] = [];
  eventStatus: number[] = [];
  private queue: string[] = [];
  private waiting: ((answer: Answer | null) => void) | null = null;
  pollStatus: number[] = [];

  push(command: Posted): void {
    const body = JSON.stringify({ wire: 1, ...command });
    if (this.waiting !== null) {
      const wake = this.waiting;
      this.waiting = null;
      wake({ status: 200, text: body });
    } else this.queue.push(body);
  }

  call = (_socket: string, method: "GET" | "POST", path: string, body: string | null): Call => {
    this.calls += 1;
    if (path === "/v1/hello") {
      this.hellos.push(body ?? "");
      return done(this.helloAnswers.shift() ?? { status: 200, text: JSON.stringify({ wire: 1, mine: true, part: PART }) });
    }
    if (path === "/v1/event" && method === "POST") {
      const posted: Posted = JSON.parse(body ?? "{}");
      this.events.push(posted);
      return done({ status: this.eventStatus.shift() ?? 204, text: "" });
    }
    const status = this.pollStatus.shift();
    if (status !== undefined) return done({ status, text: "" });
    const queued = this.queue.shift();
    if (queued !== undefined) return done({ status: 200, text: queued });
    let cancel: () => void = () => undefined;
    const answer = new Promise<Answer | null>((resolve) => {
      this.waiting = resolve;
      cancel = () => resolve(null);
    });
    return { answer, cancel: () => cancel() };
  };

  kinds(): string[] {
    return this.events.map((event) => String(event.kind));
  }
}

function done(answer: Answer): Call {
  return { answer: Promise.resolve(answer), cancel: () => undefined };
}

function rig(env: Partial<Record<EnvName, string>> = { HOME: "/h", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/run/h.sock" }, shared: Shared = { acted: [], runtime: 0 }) {
  const pi = new FakePi();
  const desk = new Desk();
  const bridge = new FakeBridge();
  const sys: Sys = {
    env: (name) => env[name],
    pid: 4242,
    readText: (path) => Promise.resolve(path.endsWith(".json") ? TARGET : null),
    listDir: () => Promise.resolve(["0123456789abcdef.json", "notes.txt"]),
    call: bridge.call,
  };
  activate(pi, sys, shared);
  return { pi, desk, bridge, shared, sys };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("the pure half", () => {
  test("the marker list is the bridge's", () => {
    const ours: string[] = [...MARKER_NAMES];
    expect(ours.toSorted()).toEqual([...MARKER_ENV_NAMES].toSorted());
  });

  test("the hook target folder, a target file, the stat line and the marker line", () => {
    expect(targetsDir("/h", undefined)).toBe("/h/.local/state/collie/hook-targets");
    expect(targetsDir("/h", "/x")).toBe("/x/collie/hook-targets");
    expect(targetsDir(undefined, "rel")).toBeNull();
    expect(socketOfTarget(TARGET)).toBe(SOCKET);
    expect(socketOfTarget(JSON.stringify({ schemaVersion: 1 }))).toBeNull();
    expect(socketOfTarget(JSON.stringify({ schemaVersion: 1, inside: { wire: 2, socket: SOCKET } }))).toBeNull();
    const fields = Array.from({ length: 30 }, (_, i) => String(i + 3)).join(" ");
    expect(selfOfStat(`77 (pi (x) y) ${fields}`)).toEqual({ pid: 77, start: 22 });
    expect(versionOfMarker("// collie-inside part pi 1.32.2\nimport x")).toBe("1.32.2");
    expect(versionOfMarker("import x")).toBeNull();
  });

  test("commands: well-formed ones only, overDraft only for a literal true", () => {
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-00000001", kind: "prompt", text: "hi" }))).toEqual({ id: "req-00000001", kind: "prompt", text: "hi" });
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-00000001", kind: "mail", text: "hi", overDraft: "yes" }))).toEqual({ id: "req-00000001", kind: "mail", text: "hi", overDraft: false });
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-00000001", kind: "mail", text: "hi", overDraft: true }))).toMatchObject({ overDraft: true });
    expect(parseCommand(JSON.stringify({ wire: 2, id: "req-00000001", kind: "prompt", text: "hi" }))).toBeNull();
    expect(parseCommand(JSON.stringify({ wire: 1, id: "bad id", kind: "prompt", text: "hi" }))).toBeNull();
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-00000001", kind: "prompt", text: "" }))).toBeNull();
    expect(parseCommand("not json")).toBeNull();
  });

  test("a failure's detail never carries the command's text", () => {
    expect(failDetail(new TypeError("boom"), "hello there")).toBe("TypeError: boom");
    expect(failDetail(new Error("could not send: please refactor the parser now"), "please refactor the parser now")).toBe("Error: could not send: (text not shown)");
    expect(failDetail("a\nb", "x")).toBe("a b");
  });
});

describe("the part inside a fake pi", () => {
  test("does nothing outside the interactive UI", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx("rpc"));
    await pi.emit("session_start", { reason: "startup" }, { ...desk.ctx(), hasUI: false });
    await Bun.sleep(30);
    expect(bridge.calls).toBe(0);
  });

  test("hello binds, then the editor word and the turn word go out with seq, editor first", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    await until(() => bridge.kinds().includes("turn.end"));
    const hello = JSON.parse(bridge.hellos[0] ?? "{}");
    expect(hello).toMatchObject({ wire: 1, harness: "pi", pid: 4242, session: "sess-1", cwd: "/work", capabilities: [...CAPABILITIES], asks: [] });
    expect(hello.env).toEqual({ HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/run/h.sock" });
    expect(bridge.events.slice(0, 2)).toEqual([
      { part: PART, kind: "draft.state", present: false, seq: 2 },
      { part: PART, kind: "turn.end", seq: 1 },
    ]);
  });

  test("a prompt is submitted as a follow-up, plain, and answered taken then sent; a steer joins the turn", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    bridge.push({ id: "req-prompt01", kind: "prompt", text: "Reply with pong." });
    await until(() => bridge.kinds().includes("sent"));
    expect(pi.sent).toEqual([{ text: "Reply with pong.", options: { deliverAs: "followUp", expandPromptTemplates: false } }]);
    expect(bridge.events.filter((event) => event.cmd === "req-prompt01").map((event) => event.kind)).toEqual(["taken", "sent"]);
    bridge.push({ id: "req-steer001", kind: "steer", text: "Stop and summarise." });
    await until(() => pi.sent.length === 2);
    expect(pi.sent[1]?.options.deliverAs).toBe("steer");
  });

  test("mail over a draft fails with draft and submits nothing; Deliver now submits beside the draft", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    desk.editor = "half a thought";
    bridge.push({ id: "mail-0000001", kind: "mail", text: "From lead: hi" });
    await until(() => bridge.kinds().includes("failed"));
    expect(bridge.events.find((event) => event.kind === "failed")).toEqual({ part: PART, kind: "failed", cmd: "mail-0000001", reason: "draft" });
    expect(pi.sent).toEqual([]);
    bridge.push({ id: "mail-0000002", kind: "mail", text: "From lead: hi", overDraft: true });
    await until(() => pi.sent.length === 1);
    expect(desk.editor).toBe("half a thought");
  });

  test("a draft question is answered with the editor's text and no caret", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    desk.editor = "abc";
    bridge.push({ id: "drf-0000001", kind: "draft" });
    await until(() => bridge.kinds().includes("draft"));
    expect(bridge.events.find((event) => event.kind === "draft")).toEqual({ part: PART, kind: "draft", cmd: "drf-0000001", text: "abc", caret: null });
  });

  test("a submit that throws is failed submit, with the error's words and never the text", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    pi.fail = new Error("stale context while sending secret plan text");
    bridge.push({ id: "req-throw001", kind: "prompt", text: "secret plan text" });
    await until(() => bridge.kinds().includes("failed"));
    expect(bridge.events.find((event) => event.kind === "failed")).toEqual({ part: PART, kind: "failed", cmd: "req-throw001", reason: "submit", detail: "Error: stale context while sending (text not shown)" });
  });

  test("an answer is refused: this part opens no asks", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    bridge.push({ id: "ans-0000001", kind: "answer", ask: "a1", decision: "allow" });
    await until(() => bridge.kinds().includes("failed"));
    expect(bridge.events.find((event) => event.kind === "failed")?.reason).toBe("unexpected");
  });

  test("a command id is acted on once, also across a reload of the part", async () => {
    const shared: Shared = { acted: [], runtime: 0 };
    const first = rig(undefined, shared);
    await first.pi.emit("session_start", { reason: "startup" }, first.desk.ctx());
    first.bridge.push({ id: "req-once0001", kind: "prompt", text: "once" });
    await until(() => first.pi.sent.length === 1);
    first.bridge.push({ id: "req-once0001", kind: "prompt", text: "once" });
    await Bun.sleep(30);
    await first.pi.emit("session_shutdown", { reason: "reload" });
    const second = rig(undefined, shared);
    await second.pi.emit("session_start", { reason: "reload" }, second.desk.ctx());
    second.bridge.push({ id: "req-once0001", kind: "prompt", text: "once" });
    await Bun.sleep(50);
    expect(first.pi.sent.length + second.pi.sent.length).toBe(1);
    expect(second.bridge.kinds()).not.toContain("taken");
  });

  test("turn words follow agent_start and agent_settled; a key that makes a draft is said", async () => {
    const { pi, desk, bridge } = rig();
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    await until(() => bridge.kinds().includes("turn.end"));
    await pi.emit("agent_start", {});
    await pi.emit("agent_settled", { aborted: true });
    await until(() => bridge.kinds().filter((kind) => kind.startsWith("turn")).length === 3);
    const turns = bridge.events.filter((event) => String(event.kind).startsWith("turn"));
    expect(turns.slice(1)).toEqual([
      { part: PART, kind: "turn.start", seq: 3 },
      { part: PART, kind: "turn.end", reason: "aborted", seq: 4 },
    ]);
    desk.editor = "h";
    desk.input?.("h");
    await until(() => bridge.events.some((event) => event.kind === "draft.state" && event.present === true));
  });

  test("a quit says bye; a reload says nothing and stops every loop", async () => {
    const quit = rig();
    await quit.pi.emit("session_start", { reason: "startup" }, quit.desk.ctx());
    await until(() => quit.bridge.kinds().includes("turn.end"));
    await quit.pi.emit("session_shutdown", { reason: "quit" });
    expect(quit.bridge.kinds().at(-1)).toBe("bye");

    const reload = rig();
    await reload.pi.emit("session_start", { reason: "startup" }, reload.desk.ctx());
    await until(() => reload.bridge.kinds().includes("turn.end"));
    await reload.pi.emit("session_shutdown", { reason: "reload" });
    const calls = reload.bridge.calls;
    await reload.pi.emit("agent_start", {});
    await Bun.sleep(50);
    expect(reload.bridge.kinds()).not.toContain("bye");
    expect(reload.bridge.calls).toBe(calls);
  });

  test("a 410 on the poll says hello again", async () => {
    const { pi, desk, bridge } = rig();
    bridge.pollStatus.push(410);
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    await until(() => bridge.hellos.length === 2);
  });

  test("not mine: no-pid asks again after a second, another reason leaves the bridge alone", async () => {
    const pid = rig();
    pid.bridge.helloAnswers.push({ status: 200, text: JSON.stringify({ wire: 1, mine: false, reason: "no-pid" }) });
    await pid.pi.emit("session_start", { reason: "startup" }, pid.desk.ctx());
    await until(() => pid.bridge.hellos.length === 2, 2500);

    const pane = rig();
    pane.bridge.helloAnswers.push({ status: 200, text: JSON.stringify({ wire: 1, mine: false, reason: "no-pane" }) });
    await pane.pi.emit("session_start", { reason: "startup" }, pane.desk.ctx());
    await Bun.sleep(1300);
    expect(pane.bridge.hellos.length).toBe(1);
    await pane.pi.emit("session_shutdown", { reason: "quit" });
    await pid.pi.emit("session_shutdown", { reason: "quit" });
  });

  test("a state word whose post failed is said again", async () => {
    const { pi, desk, bridge } = rig();
    bridge.eventStatus.push(503);
    await pi.emit("session_start", { reason: "startup" }, desk.ctx());
    await until(() => bridge.kinds().includes("turn.end"), 2500);
    expect(bridge.events.filter((event) => event.kind === "draft.state").map((event) => event.seq)).toEqual([2, 2]);
    await pi.emit("session_shutdown", { reason: "quit" });
  });
});
