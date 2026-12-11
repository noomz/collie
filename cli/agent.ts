// `collie agent prompt <session> <text...>`: a program's message to one agent session, from a terminal.
//
// A thin spelling of `collie api message send <session> --text <text>` (ADR 0187): the message goes as a
// program, sender kind `client`, with a client token at level `send` (COLLIE_API_TOKEN or
// --token-file), and the agent sees that a program wrote it, never the operator. This file holds no send
// code and no second path: it gathers the text (the words, else stdin) and hands the rest to `cmdApi`.
//
// The session is the API's opaque session id (`ses_...`, from the MCP tool `sessions` or `collie api
// events`), never a pane id: the API names sessions, and a pane id can be given to a new pane.

import { cmdApi, type ApiDeps } from "./api.ts";
import { EXIT } from "./io.ts";

/** The usage line. */
export const AGENT_PROMPT_USAGE =
  "usage: collie agent prompt <session id> <text...> [--subject <s>] [--request-id <id>] [--token-file <path>] [--instance <name>] [--json]   (text from stdin when none is given)";

/** What `agent prompt` reads besides the API's own seams. */
export interface AgentDeps extends ApiDeps {
  readonly readStdin: () => Promise<string>;
  readonly stdinIsTty: boolean;
}

/** Flags that take a value and pass through to `message send` unchanged. */
const VALUE_FLAGS = new Set(["--subject", "--request-id", "--token-file", "--instance"]);

/** `collie agent` with no verb. */
export function cmdAgent(deps: Pick<ApiDeps, "io">, args: readonly string[]): number {
  if (args.length > 0 && args[0] !== "--help" && args[0] !== "-h") deps.io.err(`error: unknown verb \`${args[0] ?? ""}\``);
  deps.io.err(AGENT_PROMPT_USAGE);
  return args.length === 0 || args[0] === "--help" || args[0] === "-h" ? EXIT.OK : EXIT.USAGE;
}

/** `collie agent prompt <session> <text...>`. */
export async function cmdAgentPrompt(deps: AgentDeps, args: readonly string[]): Promise<number> {
  const passed: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      deps.io.out(AGENT_PROMPT_USAGE);
      return EXIT.OK;
    }
    if (arg === "--json") {
      passed.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.has(flag)) {
      const value = eq < 0 ? args[i + 1] : arg.slice(eq + 1);
      if (value === undefined || value === "") {
        deps.io.err(`error: ${flag} needs a value`);
        return EXIT.USAGE;
      }
      if (eq < 0) i++;
      passed.push(flag, value);
      continue;
    }
    if (arg.startsWith("--")) {
      deps.io.err(`error: unknown flag \`${flag}\` for agent prompt`);
      deps.io.err(AGENT_PROMPT_USAGE);
      return EXIT.USAGE;
    }
    words.push(arg);
  }
  const [session, ...rest] = words;
  if (session === undefined || session === "") {
    deps.io.err(AGENT_PROMPT_USAGE);
    return EXIT.USAGE;
  }
  let text = rest.join(" ");
  if (text.trim() === "" && !deps.stdinIsTty) text = (await deps.readStdin()).replace(/\n$/u, "");
  if (text.trim() === "") {
    deps.io.err(AGENT_PROMPT_USAGE);
    return EXIT.USAGE;
  }
  return cmdApi(deps, ["message", "send", session, "--text", text, ...passed]);
}
