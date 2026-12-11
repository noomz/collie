import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hookTargetFileName } from "../../bridge/beacon/hook-targets.ts";
import { dataDescribe } from "../../bridge/inside/data-rig.ts";
import { fakeEdgeTarget, fakeLiveness } from "../../bridge/inside/fake-part.ts";
import { InsideHub, type Placer } from "../../bridge/inside/hub.ts";
import { placeHello } from "../../bridge/inside/place.ts";
import { CommandQueue } from "../../bridge/inside/queue.ts";
import { PartRegistry } from "../../bridge/inside/registry.ts";
import { InsideServer, insideSocketPath } from "../../bridge/inside/server.ts";
import type { WireEvent } from "../../bridge/inside/wire.ts";
import { activate, type OpencodeApi, type Part, type Requester, requestOverSocket } from "./tui.ts";

// The opencode part's waits on the real clock, against the bridge's real inside socket: a state word
// whose post was lost is said again after a second, and a `no-pid` answer is asked again after a
// second. Slow on purpose (about a second each); the near tests are in tui.test.ts.

const PANE = { session: "main", paneId: "w1:p1" };
const ENV = { HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/run/herdr.sock" };

/** A fake opencode: the TUI api the part is given. */
interface FakeOpencode {
  readonly api: OpencodeApi;
}

/** The least of opencode's TUI api the part needs: a shown session, an idle turn, an empty box. */
function fakeOpencode(): FakeOpencode {
  const box = { plainText: "", getClipboardText: () => "" };
  const api: OpencodeApi = {
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_shown" }) } },
    client: { session: { prompt: () => Promise.resolve(undefined) } },
    data: { listen: () => undefined, session: { status: () => "idle" } },
    renderer: { root: { getChildren: () => [box] } },
  };
  return { api };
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

/** The real placement: pane w1:p1 runs this very process in the foreground. */
const realPlacer: Placer = (hello) => placeHello(hello, [fakeEdgeTarget({ session: "main", panes: ["w1:p1"], foreground: [process.pid] })], fakeLiveness(new Map([[process.pid, 7]])));

/** A bridge: the real hub and socket, its hook target file written where the part looks. */
async function bridge(xdg: string, place: Placer = realPlacer) {
  const hub = new InsideHub({ registry: new PartRegistry({ log: () => {} }), queue: new CommandQueue(), place, log: () => {} });
  const events: WireEvent[] = [];
  hub.listen({ event: (_part, event) => void events.push(event) });
  const stateDir = temp("ocs-");
  const socket = insideSocketPath(stateDir);
  const server = new InsideServer({ socketPath: socket, hub, log: () => {} });
  expect(await server.start()).toBe(true);
  servers.push(server);
  const dir = join(xdg, "collie", "hook-targets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hookTargetFileName(stateDir)), JSON.stringify({ schemaVersion: 1, stateDir, pid: process.pid, bootedAt: 1, inside: { wire: 1, socket } }));
  return { hub, events };
}

function startPart(fake: FakeOpencode, xdg: string, request: Requester = requestOverSocket): Part {
  const part = activate(fake.api, { env: { ...ENV, HOME: "/home/nobody", XDG_STATE_HOME: xdg }, pid: process.pid, pidStartTime: null, partVersion: null, cwd: null, request });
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

dataDescribe("the opencode part's retries, on the real clock", () => {
  test("a lost state word is said again after a second", async () => {
    const xdg = temp("ocx-");
    const { hub, events } = await bridge(xdg);
    const fake = fakeOpencode();
    let lost = 0;
    const flaky: Requester = (socket, method, path, body, limitMs, signal) => {
      if (body !== null && body.includes('"kind":"draft.state"') && lost === 0) {
        lost += 1;
        return Promise.resolve(null);
      }
      return requestOverSocket(socket, method, path, body, limitMs, signal);
    };
    startPart(fake, xdg, flaky);
    await until(() => hub.partOf(PANE));
    await Bun.sleep(300);
    expect(kinds(events, "draft.state")).toHaveLength(0);
    await until(() => kinds(events, "draft.state")[0], 3000);
    expect(lost).toBe(1);
  });

  test("no-pid is asked again soon, on the short ladder", async () => {
    const xdg = temp("ocx-");
    let asked = 0;
    const place: Placer = (hello) => {
      asked += 1;
      return asked === 1 ? Promise.resolve({ kind: "not-mine", reason: "no-pid" }) : realPlacer(hello);
    };
    const { hub } = await bridge(xdg, place);
    startPart(fakeOpencode(), xdg);
    await until(() => asked >= 1);
    expect(hub.partOf(PANE)).toBeNull();
    await until(() => hub.partOf(PANE), 3000);
    expect(asked).toBe(2);
  });

});
