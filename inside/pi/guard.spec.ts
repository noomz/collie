// The guard (ADR 0140, decision 10): the pi part never calls a model, never starts a process, never
// writes a file, never loads code at run time, never writes into the person's editor, and never reads a
// key, a credential or an `.env` file. Its environment reads are the pane marker variables, `HOME` and
// `XDG_STATE_HOME`, through one typed function. It reads the part's source, comments removed.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MARKER_NAMES } from "./collie-inside.ts";

const HERE = import.meta.dir;
const PART = "collie-inside.ts";

/** The source with line and block comments removed. Strings stay: a name in a string is still a name. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

const BANNED: readonly [string, RegExp][] = [
  ["a model call", /\b(setModel|modelRegistry|registerProvider|getApiKey|complete|streamSimple)\b|\.model\b/u],
  ["a process start", /\b(child_process|spawn|spawnSync|execFile|execSync|fork)\b|(?<![.\w])exec\s*\(|\bBun\./u],
  ["a file write", /\.\s*write\s*\(|\b(writeFile|appendFile|mkdir|rename|unlink|rmdir|chmod|chown|copyFile|symlink|truncate|createWriteStream|utimes)\w*\b|\brm\s*\(/u],
  ["code loaded at run time", /\bimport\s*\(|\brequire\s*\(|\b(eval|Function)\s*\(/u],
  ["a network reach past the socket", /\bfetch\s*\(|node:(https|net|tls|dgram|dns)|\bWebSocket\b/u],
  ["a write into the editor", /\b(setEditorText|pasteToEditor)\b/u],
  ["a secret", /\b(api_?key|apikey|token|credential|password|secret)s?\b|["'`][^"'`\n]*\.env["'`]/iu],
];

/** The modules allowed: node's own, and only these. */
const IMPORTS = new Set(["node:fs/promises", "node:http", "node:url"]);

const source = (): string => code(readFileSync(join(HERE, PART), "utf8"));

describe("the pi part's source", () => {
  test("the guard reads every module the folder ships", () => {
    const shipped = readdirSync(HERE).filter((name) => /\.(ts|js|mjs|cjs|mts|cts)$/u.test(name) && !/\.(test|spec)\.ts$/u.test(name));
    expect(shipped).toEqual([PART]);
  });

  test("the linker writes the marker line: the file carries none of its own", () => {
    expect(readFileSync(join(HERE, PART), "utf8").startsWith("// collie-inside part")).toBe(false);
  });

  test("imports node's own modules only", () => {
    const from = [...source().matchAll(/\bfrom\s+["']([^"']+)["']/gu)].map((found) => found[1]);
    expect(from.length).toBeGreaterThan(0);
    for (const name of from) expect(IMPORTS.has(name ?? ""), String(name)).toBe(true);
  });

  for (const [what, pattern] of BANNED) {
    test(`never names ${what}`, () => {
      const found = pattern.exec(source());
      expect(found?.[0] ?? null, what).toBeNull();
    });
  }

  test("reads the environment in one place, through the typed name list", () => {
    const text = source();
    const uses = [...text.matchAll(/\bprocess\.(\w+)(\[\w+\])?/gu)].map((found) => found[0]);
    expect(uses.toSorted()).toEqual(["process.env[name]", "process.pid"]);
    expect(text).toContain('export type EnvName = (typeof MARKER_NAMES)[number] | "HOME" | "XDG_STATE_HOME";');
    const literal = [...text.matchAll(/\bsys\.env\("(\w+)"\)/gu)].map((found) => found[1]);
    for (const name of literal) expect(["HOME", "XDG_STATE_HOME", ...MARKER_NAMES]).toContain(name ?? "");
    expect(text).not.toMatch(/\bsys\.env\((?!"|name\))/u);
  });

  test("the guard itself catches what it bans", () => {
    const hit = (what: string, text: string): boolean => BANNED.find(([name]) => name === what)![1].test(code(text));
    expect(hit("a model call", "ctx.model.id")).toBe(true);
    expect(hit("a model call", "// ctx.model in a comment\nconst y = 1")).toBe(false);
    expect(hit("a process start", 'import { spawn } from "node:child_process"')).toBe(true);
    expect(hit("a file write", "await writeFile(p, x)")).toBe(true);
    expect(hit("a file write", "req.end(body)")).toBe(false);
    expect(hit("a process start", "cp.exec(x)")).toBe(false);
    expect(hit("a process start", "exec(\"ls\")")).toBe(true);
    expect(hit("a secret", 'readFile(".env")')).toBe(true);
    expect(hit("a secret", "const apiKey = 1")).toBe(true);
    expect(hit("code loaded at run time", 'await import("x")')).toBe(true);
  });
});
