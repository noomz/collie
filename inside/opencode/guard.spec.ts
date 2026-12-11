// The guard (ADR 0140, decision 10): Collie's opencode part never calls a model, never starts a program,
// never writes a file, never loads code at run time, and never reads a key, a token or a credential. Its
// environment reads are the multiplexer markers, HOME and XDG_STATE_HOME, each by a literal name. Its one
// call into opencode's client is `session.prompt`. It reads every module the part ships, comments removed.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MARKER_NAMES } from "./tui.ts";

const DIR = import.meta.dir;

/** The source with line and block comments removed. Strings stay: a name in a string is still a name. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

const BANNED: readonly [string, RegExp][] = [
  ["the model noun", /\bmodel\b/iu],
  ["a completion call", /\b(generate|synthetic|complete|completion|compact|shell|command)\s*\(/u],
  ["a program started", /child_process|worker_threads|\bspawn|(?<![.\w])exec(File|Sync)?\s*\(|\bfork\s*\(|\bWorker\b|\bBun\./u],
  ["a file write", /\.\s*write\s*\(|\b(writeFile|appendFile|mkdir|mkdtemp|rename|unlink|rmdir|rm|chmod|chown|copyFile|cp|symlink|link|truncate|utimes|createWriteStream|open)(Sync)?\s*\(/u],
  ["a disk-backed store", /storage\s*\.\s*store\b/u],
  ["code loaded at run time", /\bimport\s*\(|\brequire\s*\(/u],
  ["eval", /\b(eval|Function)\s*\(/u],
  ["a secret's name", /password|passwd|secret|token|credential|api[_-]?key|auth\.json|service\.json|["'/]\.env\b|\.netrc|\.ssh|keychain/iu],
  ["a computed env read", /process\s*\.\s*env\s*\[|\.\.\.\s*process\s*\.\s*env|process\s*\.\s*env\s*[^.\s]/u],
];

/** The module the part ships: every non-test source file in the folder. */
const shipped = readdirSync(DIR).filter((name) => /\.(ts|js|mjs|cjs|mts|cts|tsx|jsx)$/u.test(name) && !/\.(test|spec)\./u.test(name));
const source = (name: string): string => code(readFileSync(join(DIR, name), "utf8"));

describe("the opencode part's source", () => {
  test("the folder ships exactly one module, the one this guard reads", () => {
    expect(shipped).toEqual(["tui.ts"]);
  });

  for (const [what, pattern] of BANNED) {
    test(`never names ${what}`, () => {
      for (const name of shipped) expect(source(name), `${name}: ${what}`).not.toMatch(pattern);
    });
  }

  test("imports only node's own modules: http, fs (to read), crypto", () => {
    for (const name of shipped) {
      const specifiers = [...source(name).matchAll(/\bfrom\s+"([^"]+)"/gu)].map((match) => match[1]);
      expect(specifiers.toSorted()).toEqual(["node:crypto", "node:fs", "node:http"]);
      const fsNames = /import\s*\{([^}]*)\}\s*from\s*"node:fs"/u.exec(source(name))?.[1]?.split(",").map((part) => part.trim()).filter((part) => part !== "");
      expect(fsNames?.toSorted()).toEqual(["readFileSync", "readdirSync"]);
    }
  });

  test("reads the environment only by literal name: the markers, HOME and XDG_STATE_HOME", () => {
    const allowed = new Set<string>([...MARKER_NAMES, "HOME", "XDG_STATE_HOME"]);
    for (const name of shipped) {
      const read = [...source(name).matchAll(/process\s*\.\s*env\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/gu)].map((match) => match[1] ?? "");
      expect(read.length).toBeGreaterThan(0);
      for (const variable of read) expect(allowed.has(variable), variable).toBe(true);
    }
  });

  test("touches the process only for its pid and those env names", () => {
    for (const name of shipped) {
      for (const match of source(name).matchAll(/\bprocess\s*\.\s*([A-Za-z_]+)/gu)) expect(["env", "pid"]).toContain(match[1] ?? "");
    }
  });

  test("calls opencode's client only to submit a prompt", () => {
    for (const name of shipped) {
      const calls = [...source(name).matchAll(/\bclient\s*\.\s*([A-Za-z_.\s]+?)\s*\(/gu)].map((match) => (match[1] ?? "").replace(/\s+/gu, ""));
      expect([...new Set(calls)]).toEqual(["session.prompt"]);
    }
  });

  test("the guard itself catches what it bans", () => {
    const hit = (what: string, text: string): boolean => (BANNED.find(([name]) => name === what)?.[1] ?? /$^/u).test(code(text));
    expect(hit("the model noun", "api.ui.model.current()")).toBe(true);
    expect(hit("the model noun", "// a model is fine in a comment\nconst y = 1")).toBe(false);
    expect(hit("a completion call", "await api.client.session.generate({})")).toBe(true);
    expect(hit("a program started", 'import { spawn } from "node:child_process"')).toBe(true);
    expect(hit("a program started", "exec('ls')")).toBe(true);
    expect(hit("a program started", "/x/u.exec(text)")).toBe(false);
    expect(hit("a file write", 'writeFileSync("/x", "y")')).toBe(true);
    expect(hit("a file write", "call.end(body)")).toBe(false);
    expect(hit("a disk-backed store", 'api.storage.store("k", {})')).toBe(true);
    expect(hit("a secret's name", 'readFileSync("~/.config/opencode/service.json")')).toBe(true);
    expect(hit("a secret's name", 'readFileSync(`${home}/.env`)')).toBe(true);
    expect(hit("a secret's name", "facts.env[name]")).toBe(false);
    expect(hit("a computed env read", "process.env[name]")).toBe(true);
    expect(hit("a computed env read", "const all = { ...process.env }")).toBe(true);
    expect(hit("a computed env read", "process.env.HOME")).toBe(false);
  });
});
