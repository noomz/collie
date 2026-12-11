import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dataDescribe } from "../../bridge/inside/data-rig.ts";
import { fakeEdgeTarget, fakeLiveness } from "../../bridge/inside/fake-part.ts";
import { InsideHub } from "../../bridge/inside/hub.ts";
import { placeHello } from "../../bridge/inside/place.ts";
import { CommandQueue } from "../../bridge/inside/queue.ts";
import { PartRegistry } from "../../bridge/inside/registry.ts";
import { InsideServer, insideSocketPath } from "../../bridge/inside/server.ts";
import type { WireEvent } from "../../bridge/inside/wire.ts";
import { activate, nodeSys, type EnvName, type PiContext, type PiEvent, type PiEventName, type SubmitOptions } from "./collie-inside.ts";

// The pi part against the real bridge inside server: the real socket, parser, placement, hub and queue.
// Only pi is faked, and the multiplexer session the placement reads.

const PANE = { session: "main", paneId: "w1:p1" };

const servers: InsideServer[] = [];
const quits: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const quit of quits.splice(0)) await quit();
  for (const server of servers.splice(0)) server.stop();
});

type Handler = (event: PiEvent | undefined, ctx: PiContext | undefined) => Promise<void> | undefined;

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

dataDescribe("the pi part and the real bridge", () => {
  test("binds by hello, submits a prompt and says sent, sends a mail back over a draft, counts its turn words", async () => {
    const state = mkdtempSync(join(tmpdir(), "pi-"));
    const hub = new InsideHub({ registry: new PartRegistry({ log: () => {} }), queue: new CommandQueue(), place: (hello) => placeHello(hello, [fakeEdgeTarget({ session: "main", panes: ["w1:p1", "w1:p2"], foreground: [process.pid] })], fakeLiveness(new Map([[process.pid, 7]]))) });
    const events: WireEvent[] = [];
    hub.listen({ event: (_part, event) => events.push(event) });
    const socket = insideSocketPath(state);
    const server = new InsideServer({ socketPath: socket, hub, log: () => {} });
    expect(await server.start()).toBe(true);
    servers.push(server);
    mkdirSync(join(state, "collie", "hook-targets"), { recursive: true });
    writeFileSync(join(state, "collie", "hook-targets", "0123456789abcdef.json"), JSON.stringify({ schemaVersion: 1, stateDir: state, pid: process.pid, inside: { wire: 1, socket } }));

    const env = new Map<EnvName, string>([
      ["HOME", "/nowhere"],
      ["XDG_STATE_HOME", state],
      ["HERDR_PANE_ID", "w1:p1"],
      ["HERDR_SOCKET_PATH", "/run/herdr.sock"],
    ]);
    const real = nodeSys((name) => env.get(name), process.pid);
    // The placement's pid probe knows start time 7; the part sends none, as on a host with no \`/proc\`.
    const sys = { ...real, readText: (path: string) => (path === "/proc/self/stat" ? Promise.resolve(null) : real.readText(path)) };

    const handlers = new Map<PiEventName, Handler[]>();
    const sent: { text: string; options: SubmitOptions }[] = [];
    let editor = "";
    const pi = {
      on: (event: PiEventName, handler: Handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      sendUserMessage: (text: string, options: SubmitOptions) => void sent.push({ text, options }),
    };
    const emit = (event: PiEventName, payload?: PiEvent, ctx?: PiContext): Promise<void> => Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx))).then(() => undefined);
    activate(pi, sys, { acted: [], runtime: 0 });
    quits.push(() => emit("session_shutdown", { reason: "quit" }));
    await emit("session_start", { reason: "startup" }, { hasUI: true, mode: "tui", cwd: "/work", isIdle: () => true, ui: { getEditorText: () => editor }, sessionManager: { getSessionId: () => "s-1" } });

    // Hello binds the pane, and the state words reach the hub with their count, the editor first.
    await until(() => hub.partOf(PANE) !== null && events.some((event) => event.kind === "turn.end"));
    const words = events.filter((event) => event.kind === "draft.state" || event.kind === "turn.end");
    expect(words.map((event) => event.kind)).toEqual(["draft.state", "turn.end"]);
    for (const word of words) expect("seq" in word ? word.seq : null).toBeNumber();

    // A phone prompt: queued by the bridge, taken by the part's poll, submitted into pi, reported sent.
    expect(hub.enqueue(PANE, { id: "req-pidata01", kind: "prompt", text: "Reply with pong." })).toEqual({ ok: true });
    expect(await hub.waitFor("req-pidata01", ["sent", "failed"], 5000)).toBe("sent");
    expect(sent).toEqual([{ text: "Reply with pong.", options: { deliverAs: "followUp", expandPromptTemplates: false } }]);

    // A WalkyTalky message while the person has a draft: failed with reason draft, nothing submitted.
    editor = "half a thought";
    expect(hub.enqueue(PANE, { id: "mail-pidata1", kind: "mail", text: "From lead: hi" })).toEqual({ ok: true });
    expect(await hub.waitFor("mail-pidata1", ["sent", "failed"], 5000)).toBe("failed");
    expect(events.find((event) => event.kind === "failed")).toMatchObject({ cmd: "mail-pidata1", reason: "draft" });
    expect(sent.length).toBe(1);

    // A turn: its words carry a count above the ones before.
    await emit("agent_start", {});
    await until(() => events.some((event) => event.kind === "turn.start"));
    await emit("agent_settled", { aborted: false });
    await until(() => events.filter((event) => event.kind === "turn.end").length === 2);
    const seqs = events.flatMap((event) => (event.kind === "turn.start" || event.kind === "turn.end" || event.kind === "draft.state" ? [event.seq] : []));
    expect(seqs.every((seq) => seq !== null)).toBe(true);
    const turns = events.filter((event) => event.kind === "turn.start" || event.kind === "turn.end");
    expect(turns.map((event) => event.kind)).toEqual(["turn.end", "turn.start", "turn.end"]);
    expect(turns.map((event) => ("seq" in event ? event.seq : null))).toEqual(turns.map((event) => ("seq" in event ? event.seq : null)).toSorted((a, b) => (a ?? 0) - (b ?? 0)));

    // A quit says bye: the pane has no part, and the screen path holds again.
    await emit("session_shutdown", { reason: "quit" });
    expect(hub.partOf(PANE)).toBeNull();
  });
});
