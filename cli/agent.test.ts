import { describe, expect, test } from "bun:test";

import { AGENT_PROMPT_USAGE, type AgentDeps, cmdAgentPrompt } from "./agent.ts";
import { context } from "./fakes.ts";
import { EXIT } from "./io.ts";
import { asJsonString, type JsonObject, parseJsonObject } from "../web/src/lib/json.ts";

interface Seen {
  url: string;
  init: RequestInit;
}

interface Harness {
  readonly deps: AgentDeps;
  readonly out: string[];
  readonly err: string[];
  readonly seen: Seen[];
}

function harness(over: Partial<AgentDeps> = {}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const seen: Seen[] = [];
  const deps: AgentDeps = {
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    load: () => context({}, { port: 8787 }),
    known: () => [],
    ambient: { COLLIE_API_TOKEN: "tok" },
    fetch: (url, init) => {
      seen.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ id: "m1", state: "delivered", form: "nudge" }), { status: 200 }));
    },
    readStdin: () => Promise.resolve("from stdin\n"),
    stdinIsTty: true,
    ...over,
  };
  return { deps, out, err, seen };
}

/** The JSON body of the first request the verb made; throws when it made none. */
function bodyOf(seen: readonly Seen[]): JsonObject {
  const body = parseJsonObject(String(seen[0]?.init.body ?? ""));
  if (body === undefined) throw new Error("no JSON request was made");
  return body;
}

describe("collie agent prompt", () => {
  test("posts the words as a program's message to the session, with the token", async () => {
    const h = harness();
    expect(await cmdAgentPrompt(h.deps, ["ses_abc", "run", "the", "tests"])).toBe(EXIT.OK);
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]?.url).toBe("http://127.0.0.1:8787/api/pane/ses_abc/message");
    expect(h.seen[0]?.init.method).toBe("POST");
    expect(new Headers(h.seen[0]?.init.headers).get("authorization")).toBe("Bearer tok");
    expect(asJsonString(bodyOf(h.seen).text)).toBe("run the tests");
  });

  test("reads the text from stdin when no words are given", async () => {
    const h = harness({ stdinIsTty: false });
    expect(await cmdAgentPrompt(h.deps, ["ses_abc"])).toBe(EXIT.OK);
    expect(asJsonString(bodyOf(h.seen).text)).toBe("from stdin");
  });

  test("passes the subject and the request id through", async () => {
    const h = harness();
    expect(await cmdAgentPrompt(h.deps, ["ses_abc", "hi", "--subject", "ci", "--request-id=req-12345678"])).toBe(EXIT.OK);
    const body = bodyOf(h.seen);
    expect(asJsonString(body.subject)).toBe("ci");
    expect(asJsonString(body.requestId)).toBe("req-12345678");
  });

  test("with no session or no text it says the usage and sends nothing", async () => {
    for (const args of [[], ["ses_abc"]]) {
      const h = harness();
      expect(await cmdAgentPrompt(h.deps, args)).toBe(EXIT.USAGE);
      expect(h.err).toContain(AGENT_PROMPT_USAGE);
      expect(h.seen).toHaveLength(0);
    }
  });

  test("refuses a flag it does not pass, and a token in a flag", async () => {
    const h = harness();
    expect(await cmdAgentPrompt(h.deps, ["ses_abc", "hi", "--token", "x"])).toBe(EXIT.USAGE);
    expect(h.seen).toHaveLength(0);
  });

  test("with no token it sends nothing", async () => {
    const h = harness({ ambient: {} });
    expect(await cmdAgentPrompt(h.deps, ["ses_abc", "hi"])).toBe(EXIT.STATE);
    expect(h.seen).toHaveLength(0);
  });
});
