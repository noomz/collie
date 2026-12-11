import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MARKER_ENV_NAMES } from "../../bridge/beacon/env-markers.ts";
import { hookTargetFileName } from "../../bridge/beacon/hook-targets.ts";
import { dataDescribe } from "../../bridge/inside/data-rig.ts";
import { fakeEdgeTarget, fakeLiveness, FakePart } from "../../bridge/inside/fake-part.ts";
import { InsideHub, type Placer } from "../../bridge/inside/hub.ts";
import { placeHello } from "../../bridge/inside/place.ts";
import { CommandQueue } from "../../bridge/inside/queue.ts";
import { PartRegistry } from "../../bridge/inside/registry.ts";
import { InsideServer, insideSocketPath } from "../../bridge/inside/server.ts";
import type { WireEvent } from "../../bridge/inside/wire.ts";
import { PART_MARKER } from "../../cli/harness-link.ts";
import {
  activate,
  answeredWord,
  type BoxNode,
  type DataEvent,
  failDetail,
  findPromptBox,
  type InboxItem,
  MARKER_NAMES,
  messageIdOf,
  notMineWaitMs,
  type OpencodeApi,
  type Part,
  parseCommand,
  type Requester,
  requestOverSocket,
  socketOfTarget,
  startOfStat,
  type TakenIds,
  targetsDir,
  thrownWord,
  turnOfEvent,
  versionOfMarker,
} from "./tui.ts";

// Collie's opencode part, driven by a fake opencode TUI api (no opencode process) against the bridge's
// REAL inside socket: the server, the hub, the queue and the placement are the bridge's own, and the
// placement runs on this test's real pid as the pane's foreground.

const SID = "ses_shown";
const PANE = { session: "main", paneId: "w1:p1" };
const ENV = { HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/run/herdr.sock" };

/** An error the way opencode's client throws one: an `Error` carrying `_tag`. */
function tagged(tag: string, message: string): Error {
  return Object.assign(new Error(message), { _tag: tag });
}

interface FakeRoute {
  type: string;
  sessionID?: string;
}

/** What a test changes in the fake opencode: the route, the sessions' statuses, a submit failure. */
interface FakeState {
  route: FakeRoute | undefined;
  statuses: Map<string, string>;
  fail: Error | undefined;
}

/** A fake opencode TUI api: a router, a session store, a data stream, a renderer tree with the prompt box. */
function fakeOpencode() {
  const state: FakeState = { route: { type: "session", sessionID: SID }, statuses: new Map(), fail: undefined };
  const stored = new Map<string, InboxItem>();
  const prompts: { sessionID: string; id: string; text: string; delivery: string }[] = [];
  const listeners = new Set<(event: { readonly details?: DataEvent }) => void>();
  // The prompt box carries its own `getClipboardText`, as opencode's prompt component sets it.
  const box = { plainText: "", cursorOffset: 0, getClipboardText: () => "" };
  const root: BoxNode = { getChildren: () => [{ getChildren: () => [box] }, { plainText: "a dialog textarea" }] };
  const memory = new Map<string, TakenIds>();
  const api: OpencodeApi = {
    app: { version: "2.5.1" },
    ui: { router: { current: () => state.route } },
    client: {
      session: {
        prompt(input) {
          if (state.fail !== undefined) return Promise.reject(state.fail);
          const held = stored.get(input.id);
          if (held !== undefined) return Promise.resolve(held);
          prompts.push(input);
          const item = { id: input.id, payload: { text: input.text } };
          stored.set(input.id, item);
          return Promise.resolve(item);
        },
      },
    },
    data: {
      listen(receive) {
        listeners.add(receive);
        return () => void listeners.delete(receive);
      },
      session: { status: (id) => state.statuses.get(id) ?? "idle" },
    },
    renderer: { root },
    storage: {
      memory(key, options) {
        const held = memory.get(key) ?? options.initial;
        memory.set(key, held);
        return [held, (change) => change(held)] as const;
      },
    },
  };
  const emit = (type: string, sessionID: string): void => {
    for (const receive of listeners) receive({ details: { type, data: { sessionID } } });
  };
  const type = (text: string): void => {
    box.plainText = text;
    box.cursorOffset = text.length;
  };
  return { api, state, prompts, stored, emit, type, listeners };
}

const scratch: string[] = [];
const servers: InsideServer[] = [];
const parts: Part[] = [];
afterEach(() => {
  for (const part of parts.splice(0)) part.stop();
  for (const server of servers.splice(0)) server.stop();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** The real placement: one Herdr session whose pane w1:p1 runs this very process in the foreground. */
const realPlacer: Placer = (hello) => placeHello(hello, [fakeEdgeTarget({ session: "main", panes: ["w1:p1", "w1:p2"], foreground: [process.pid] })], fakeLiveness(new Map([[process.pid, 7]])));

/** A bridge: the real hub and socket, its hook target file written where the part looks. */
async function bridge(xdg: string, place: Placer = realPlacer) {
  const hub = new InsideHub({ registry: new PartRegistry({ log: () => {} }), queue: new CommandQueue(), place, log: () => {} });
  const events: WireEvent[] = [];
  hub.listen({ event: (_part, event) => void events.push(event) });
  const stateDir = temp("ocb-");
  const socket = insideSocketPath(stateDir);
  const server = new InsideServer({ socketPath: socket, hub, log: () => {} });
  expect(await server.start()).toBe(true);
  servers.push(server);
  const dir = join(xdg, "collie", "hook-targets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hookTargetFileName(stateDir)), JSON.stringify({ schemaVersion: 1, stateDir, pid: process.pid, bootedAt: 1, inside: { wire: 1, socket } }));
  return { hub, events, socket };
}

/** The part, started on a fake opencode in a fresh state folder. */
function startPart(fake: ReturnType<typeof fakeOpencode>, xdg: string, request: Requester = requestOverSocket): Part {
  const part = activate(fake.api, { env: { ...ENV, HOME: "/home/nobody", XDG_STATE_HOME: xdg }, pid: process.pid, pidStartTime: null, partVersion: "1.32.2", cwd: null, request });
  parts.push(part);
  return part;
}

/** Wait until `read` gives a value, or fail after `ms`. */
async function until<T>(read: () => T | null | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

const kinds = (events: readonly WireEvent[], kind: string): WireEvent[] => events.filter((event) => event.kind === kind);

describe("the rules, pinned to the bridge's", () => {
  test("the marker names are the bridge's marker table, and the marker line is the linker's", () => {
    const ours: string[] = [...MARKER_NAMES];
    expect(ours.toSorted()).toEqual([...MARKER_ENV_NAMES].toSorted());
    expect(versionOfMarker(`${PART_MARKER} opencode 1.32.2\nexport default {}`)).toBe("1.32.2");
    expect(versionOfMarker(`${PART_MARKER} pi 1.32.2`)).toBeNull();
    expect(versionOfMarker("// someone else's plugin")).toBeNull();
  });

  test("the hook target folder and file", () => {
    expect(targetsDir("/home/a", undefined)).toBe("/home/a/.local/state/collie/hook-targets");
    expect(targetsDir("/home/a", "/x/state")).toBe("/x/state/collie/hook-targets");
    expect(targetsDir(undefined, "relative")).toBeNull();
    expect(socketOfTarget(JSON.stringify({ schemaVersion: 1, inside: { wire: 1, socket: "/s/inside/sock" } }))).toBe("/s/inside/sock");
    expect(socketOfTarget(JSON.stringify({ schemaVersion: 1, inside: { wire: 2, socket: "/s" } }))).toBeNull();
    expect(socketOfTarget(JSON.stringify({ schemaVersion: 1 }))).toBeNull();
    expect(socketOfTarget("not json")).toBeNull();
  });

  test("the start time is field 22 of /proc/self/stat, read after the last bracket", () => {
    const fields = Array.from({ length: 20 }, (_, at) => String(at + 3)).join(" ");
    expect(startOfStat(`4242 (open (code)) ${fields}`)).toBe(22);
    expect(startOfStat("garbage")).toBeNull();
  });

  test("not mine: the no-pid ladder, then five minutes", () => {
    expect([0, 1, 2, 3, 4].map((step) => notMineWaitMs("no-pid", step))).toEqual([1000, 3000, 10_000, 30_000, 300_000]);
    expect(notMineWaitMs("no-pane", 0)).toBe(300_000);
  });

  test("commands parse as the wire says, and only those", () => {
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-abc12345", kind: "mail", text: "hi", overDraft: true }))).toEqual({ id: "req-abc12345", kind: "mail", text: "hi", overDraft: true });
    expect(parseCommand(JSON.stringify({ wire: 1, id: "req-abc12345", kind: "mail", text: "hi", overDraft: "yes" }))).toEqual({ id: "req-abc12345", kind: "mail", text: "hi" });
    expect(parseCommand(JSON.stringify({ wire: 2, id: "req-abc12345", kind: "prompt", text: "x" }))).toBeNull();
    expect(parseCommand(JSON.stringify({ wire: 1, id: "short", kind: "prompt", text: "x" }))).toBeNull();
  });

  test("a failure's detail never carries the command's text", () => {
    const text = "please deploy the secret plan now";
    expect(failDetail(new Error(`refused: ${text}`), text)).toBe("Error: refused: (text not shown)");
    expect(failDetail(tagged("ConflictError", "busy"), text)).toBe("Error: busy");
  });

  test("a submit's word: a refusal by tag is dropped, any other throw is submit, another text under the id is replay", () => {
    expect(thrownWord(tagged("SessionNotFoundError", "gone"))).toMatchObject({ kind: "failed", reason: "dropped" });
    expect(thrownWord(tagged("ConflictError", "busy"))).toMatchObject({ kind: "failed", reason: "dropped" });
    expect(thrownWord(new Error("socket hang up"))).toMatchObject({ kind: "failed", reason: "submit" });
    expect(answeredWord({ id: "m", payload: { text: "same" } }, "same")).toEqual({ kind: "sent" });
    expect(answeredWord({ id: "m", payload: { text: "older" } }, "same")).toMatchObject({ kind: "failed", reason: "replay" });
    expect(messageIdOf("req-abc12345")).toBe(messageIdOf("req-abc12345"));
    expect(messageIdOf("req-abc12345")).toMatch(/^msg_collie[0-9a-f]{32}$/u);
  });

  test("the prompt box is found only when exactly one is there", () => {
    const box = (text: string) => ({ plainText: text, getClipboardText: () => "" });
    const tree = (...children: BoxNode[]): BoxNode => ({ getChildren: () => children });
    expect(findPromptBox(tree(tree(box("draft"))))?.plainText).toBe("draft");
    expect(findPromptBox(tree({ plainText: "no clipboard of its own" }))).toBeNull();
    expect(findPromptBox(tree(box("a"), box("b")))).toBeNull();
    expect(findPromptBox(undefined)).toBeNull();
  });

  test("turn words come only from the shown session's execution events", () => {
    expect(turnOfEvent({ type: "session.execution.started", data: { sessionID: SID } }, SID)).toEqual({ kind: "turn.start" });
    expect(turnOfEvent({ type: "session.execution.interrupted", data: { sessionID: SID } }, SID)).toEqual({ kind: "turn.end", reason: "interrupted" });
    expect(turnOfEvent({ type: "session.execution.started", data: { sessionID: "ses_child" } }, SID)).toBeNull();
    expect(turnOfEvent({ type: "session.status", data: { sessionID: SID } }, SID)).toBeNull();
    expect(turnOfEvent({ type: "session.execution.started", data: { sessionID: SID } }, null)).toBeNull();
  });
});

dataDescribe("the part against the bridge's real inside socket", () => {
  test("hello binds the pane by this pid, and the state words follow with their counts", async () => {
    const xdg = temp("ocx-");
    const { hub, events } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    const bound = await until(() => hub.partOf(PANE));
    expect(bound.pid).toBe(process.pid);
    // After the hello: the box first, then the turn, each with a count.
    const draft = await until(() => kinds(events, "draft.state")[0]);
    const turn = await until(() => kinds(events, "turn.end")[0]);
    expect(draft).toMatchObject({ present: false });
    expect(turn).toMatchObject({ kind: "turn.end" });
    const seqOf = (event: WireEvent): number => ("seq" in event && event.seq !== null ? event.seq : -1);
    expect(seqOf(draft)).toBeGreaterThan(0);
    expect(seqOf(turn)).toBeGreaterThan(0);
    expect(hub.turnOf(PANE)).toBe("idle");
    expect(hub.draftOf(PANE)).toBe(false);

    // A turn of the shown session: a new word with a higher count; a child session's turn says nothing.
    fake.emit("session.execution.started", "ses_child");
    fake.emit("session.execution.started", SID);
    const start = await until(() => kinds(events, "turn.start")[0]);
    expect(seqOf(start)).toBeGreaterThan(seqOf(turn));
    expect(kinds(events, "turn.start")).toHaveLength(1);
    expect(hub.turnOf(PANE)).toBe("running");
    fake.emit("session.execution.succeeded", SID);
    const end = await until(() => kinds(events, "turn.end")[1]);
    expect(seqOf(end)).toBeGreaterThan(seqOf(start));
    expect(end).toMatchObject({ reason: "succeeded" });

    // The person types: the box's word flips, as a boolean, never the text.
    fake.type("half a thought");
    const typed = await until(() => kinds(events, "draft.state").find((event) => "present" in event && event.present));
    expect(JSON.stringify(typed)).not.toContain("half a thought");
    expect(hub.draftOf(PANE)).toBe(true);
  });

  test("a prompt is submitted into the shown session as its own turn, and answered sent", async () => {
    const xdg = temp("ocx-");
    const { hub } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    await until(() => hub.partOf(PANE));
    expect(hub.enqueue(PANE, { id: "req-prompt001", kind: "prompt", text: "Reply with pong." })).toEqual({ ok: true });
    expect(await hub.waitFor("req-prompt001", ["sent", "failed"], 5000)).toBe("sent");
    expect(fake.prompts).toEqual([{ sessionID: SID, id: messageIdOf("req-prompt001"), text: "Reply with pong.", delivery: "queue" }]);
  });

  test("mail with a draft in the box answers failed with reason draft, and nothing is submitted", async () => {
    const xdg = temp("ocx-");
    const { hub } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    await until(() => hub.partOf(PANE));
    // The draft appears after the bridge last heard "no draft": the part reads the box right before the submit.
    fake.type("my own words");
    hub.enqueue(PANE, { id: "wt-mail00001", kind: "mail", text: "[walky-talky] hello" });
    expect(await hub.waitFor("wt-mail00001", ["sent", "failed"], 5000)).toBe("failed");
    expect(hub.failReasonOf("wt-mail00001")).toBe("draft");
    expect(fake.prompts).toEqual([]);

    // Deliver now: the person's choice goes in beside the draft, the box unread.
    hub.enqueue(PANE, { id: "wt-mail00002", kind: "mail", text: "[walky-talky] now", overDraft: true });
    expect(await hub.waitFor("wt-mail00002", ["sent", "failed"], 5000)).toBe("sent");

    // An empty box takes the mail.
    fake.type("");
    hub.enqueue(PANE, { id: "wt-mail00003", kind: "mail", text: "[walky-talky] later" });
    expect(await hub.waitFor("wt-mail00003", ["sent", "failed"], 5000)).toBe("sent");
    expect(fake.prompts.map((prompt) => prompt.text)).toEqual(["[walky-talky] now", "[walky-talky] later"]);
  });

  test("a draft question is answered with the box; refusals and faults carry their reason and detail", async () => {
    const xdg = temp("ocx-");
    const { hub, events } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    await until(() => hub.partOf(PANE));
    fake.type("half a thought");
    hub.enqueue(PANE, { id: "drf-0000001", kind: "draft" });
    await until(() => kinds(events, "draft")[0]);
    expect(kinds(events, "draft")[0]).toMatchObject({ cmd: "drf-0000001", text: "half a thought", caret: 14 });

    fake.state.fail = tagged("SessionNotFoundError", "no such session");
    hub.enqueue(PANE, { id: "req-refused01", kind: "prompt", text: "anything" });
    expect(await hub.waitFor("req-refused01", ["sent", "failed"], 5000)).toBe("failed");
    expect(hub.failReasonOf("req-refused01")).toBe("dropped");
    expect(hub.failDetailOf("req-refused01")).toBe("SessionNotFoundError: no such session");

    fake.state.fail = new Error("socket hang up while sending the secret plan");
    hub.enqueue(PANE, { id: "req-fault001", kind: "prompt", text: "the secret plan" });
    expect(await hub.waitFor("req-fault001", ["sent", "failed"], 5000)).toBe("failed");
    expect(hub.failReasonOf("req-fault001")).toBe("submit");
    expect(hub.failDetailOf("req-fault001")).toBe("Error: socket hang up while sending (text not shown)");

    // The home screen: no session shown, nothing submitted, so the screen road may run it once.
    fake.state.fail = undefined;
    fake.state.route = { type: "home" };
    hub.enqueue(PANE, { id: "req-home0001", kind: "prompt", text: "x" });
    expect(await hub.waitFor("req-home0001", ["sent", "failed"], 5000)).toBe("failed");
    expect(hub.failReasonOf("req-home0001")).toBe("dropped");
  });

  test("a session switch moves the turn word and the submit with the person's view", async () => {
    const xdg = temp("ocx-");
    const { hub, events } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    await until(() => hub.partOf(PANE));
    await until(() => kinds(events, "turn.end")[0]);
    fake.state.statuses.set("ses_other", "running");
    fake.state.route = { type: "session", sessionID: "ses_other" };
    await until(() => kinds(events, "turn.start")[0]);
    expect(hub.turnOf(PANE)).toBe("running");
    hub.enqueue(PANE, { id: "req-switch01", kind: "prompt", text: "to the other" });
    expect(await hub.waitFor("req-switch01", ["sent", "failed"], 5000)).toBe("sent");
    expect(fake.prompts[0]?.sessionID).toBe("ses_other");
  });

  test("a newer part for the pane ends this one's id; it says hello again and every state word with it", async () => {
    const xdg = temp("ocx-");
    const { hub, events, socket } = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    const first = await until(() => hub.partOf(PANE));
    await until(() => kinds(events, "turn.end")[0]);
    const other = new FakePart(socket, { env: ENV, pidStartTime: 7 });
    expect((await other.hello()).status).toBe(200);
    const again = await until(() => {
      const now = hub.partOf(PANE);
      return now !== null && now.partId !== first.partId && now.partId !== other.partId ? now : null;
    });
    expect(again.pid).toBe(process.pid);
    await until(() => kinds(events, "turn.end").find((event) => event.part === again.partId));
    await until(() => kinds(events, "draft.state").find((event) => event.part === again.partId));
  });

  test("a hello for a pane of no session here is not mine, and binds nothing", async () => {
    const xdg = temp("ocx-");
    let answered = 0;
    const place: Placer = async (hello) => {
      const result = await realPlacer(hello);
      answered += 1;
      return result;
    };
    const { hub } = await bridge(xdg, place);
    const fake = fakeOpencode();
    parts.push(activate(fake.api, { env: { HERDR_PANE_ID: "w9:p9", HERDR_SOCKET_PATH: "/run/herdr.sock", HOME: "/home/nobody", XDG_STATE_HOME: xdg }, pid: process.pid, pidStartTime: null, partVersion: null, cwd: null }));
    await until(() => answered >= 1);
    await Bun.sleep(100);
    expect(hub.partOf(PANE)).toBeNull();
    expect(hub.partOf({ session: "main", paneId: "w9:p9" })).toBeNull();
  });

  test("one command id reaches opencode once, even when two bridges hand it out", async () => {
    const xdg = temp("ocx-");
    const one = await bridge(xdg);
    const two = await bridge(xdg);
    const fake = fakeOpencode();
    startPart(fake, xdg);
    await until(() => one.hub.partOf(PANE));
    await until(() => two.hub.partOf(PANE));
    one.hub.enqueue(PANE, { id: "req-twice001", kind: "prompt", text: "once" });
    expect(await one.hub.waitFor("req-twice001", ["sent", "failed"], 5000)).toBe("sent");
    two.hub.enqueue(PANE, { id: "req-twice001", kind: "prompt", text: "once" });
    expect(await two.hub.waitFor("req-twice001", ["taken"], 5000)).toBe("taken");
    await Bun.sleep(200);
    expect(fake.prompts).toHaveLength(1);
  });

  test("stop says bye: the pane falls back to the screen path at once", async () => {
    const xdg = temp("ocx-");
    const { hub } = await bridge(xdg);
    const fake = fakeOpencode();
    const part = startPart(fake, xdg);
    await until(() => hub.partOf(PANE));
    part.stop();
    await until(() => hub.partOf(PANE) === null);
    expect(fake.listeners.size).toBe(0);
    expect(hub.enqueue(PANE, { id: "req-after001", kind: "prompt", text: "x" })).toEqual({ ok: false, reason: "no-part" });
  });
});
