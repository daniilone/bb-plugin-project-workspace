import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_LINE_PREVIEW_CHARS, MAX_MATCHES_PER_FILE } from "../lib/file-search-contract";
import { searchLocalFiles } from "../lib/local-search";

const rg = vi.hoisted(() => ({ stdout: undefined as string | undefined, calls: [] as string[][], real: false }));

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = (file: string, args: string[], options: object) => promisify(actual.execFile)(file, args, options);
  return {
    ...actual,
    execFile: Object.assign(actual.execFile.bind(actual), {
      [promisify.custom]: async (file: string, args: string[], options: object) => {
        if (file !== "rg" || rg.real) return execFile(file, args, options);
        rg.calls.push(args);
        if (rg.stdout !== undefined) return { stdout: rg.stdout };
        throw Object.assign(new Error("spawn rg ENOENT"), { code: "ENOENT" });
      },
    }),
  };
});

vi.mock("@get-bb/plugin-sdk/host", () => ({
  experimental_defineHostEntry: (entry: unknown) => entry,
  experimental_runVcsProcess: vi.fn(),
}));

const hasRg = (() => {
  try { execFileSync("rg", ["--version"], { stdio: "ignore", windowsHide: true }); return true; }
  catch { return false; }
})();

describe("searchLocalFiles", () => {
  let root: string;
  const signal = () => new AbortController().signal;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "project-search-"));
    rg.stdout = undefined;
    rg.calls = [];
    rg.real = false;
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("dispatches the host RPC with contract defaults", async () => {
    const { default: entry } = await import("../host");
    const { gitHostContract } = await import("../lib/git-contract");
    const method = gitHostContract.project_search;
    const host = entry as unknown as { handlers: {
      project_search(input: ReturnType<typeof method.input.parse>, context: { signal: AbortSignal }): Promise<unknown>;
    } };
    await writeFile(join(root, "text"), "Needle");
    const input = method.input.parse({ cwd: root, query: "needle" });
    const output = method.output.parse(await host.handlers.project_search(input, { signal: signal() }));
    expect(output.matches).toMatchObject([{ path: "text", line: 1, column: 1 }]);
  });

  it("uses ripgrep JSON byte offsets, with paths relative to the project", async () => {
    await mkdir(join(root, "sub"));
    const before = "\u044f\ud83d\ude00" + " ".repeat(440);
    const word = "\u043c\u0438\u0440";
    rg.stdout = JSON.stringify({ type: "match", data: {
      path: { text: "./sub/file.txt" }, lines: { text: before + word + "\r\n" }, line_number: 4,
      submatches: [{ start: Buffer.byteLength(before), end: Buffer.byteLength(before + word) }],
    } });
    const result = await searchLocalFiles(root, { query: word, path: "sub" }, signal());
    expect(result.engine).toBe("rg");
    expect(rg.calls[0]).toContain("--no-config");
    expect(rg.calls[0].slice(-4)).toEqual(["-e", word, "--", "./sub"]);
    const [match] = result.matches;
    expect(match).toMatchObject({ path: "sub/file.txt", line: 4, column: before.length + 1, endColumn: before.length + word.length + 1 });
    expect(match.preview.length).toBeLessThanOrEqual(MAX_LINE_PREVIEW_CHARS);
    expect(match.preview.slice(match.matchStart, match.matchEnd)).toBe(word);
  });

  it.skipIf(!hasRg)("runs actual ripgrep with ignore rules and flag-shaped queries", async () => {
    rg.real = true;
    execFileSync("git", ["init", "-q", root], { windowsHide: true });
    await mkdir(join(root, "sub"));
    await mkdir(join(root, "sub", "node_modules"));
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(join(root, "sub", "file.txt"), "prefix --help\n");
    await writeFile(join(root, "sub", "ignored.txt"), "--help\n");
    await writeFile(join(root, "sub", "node_modules", "nested.txt"), "--help\n");
    const result = await searchLocalFiles(root, { query: "--help", path: "sub" }, signal());
    expect(result).toMatchObject({
      engine: "rg", matches: [{ path: "sub/file.txt", line: 1, column: 8, endColumn: 14 }],
    });
    const all = await searchLocalFiles(root, { query: "--help", path: "sub", includeIgnored: true }, signal());
    expect(all.matches.map(match => match.path).sort()).toEqual(["sub/file.txt", "sub/ignored.txt", "sub/node_modules/nested.txt"]);
  });

  it("falls back to Node for case-insensitive Unicode regex and zero-length matches", async () => {
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "text"), "\ud83d\ude00 \u041c\u0418\u0420 42\r\n");
    const result = await searchLocalFiles(root, { path: "sub", query: "\u043c\u0438\u0440 \\d+", regex: true }, signal());
    expect(result).toMatchObject({ engine: "node", matches: [{ path: "sub/text", line: 1, column: 4, endColumn: 10 }] });
    const zero = await searchLocalFiles(root, { query: "(?=.)", regex: true }, signal());
    expect(zero.matches.map(match => match.column)).toEqual([1, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("validates regex before starting an engine", async () => {
    await expect(searchLocalFiles(root, { query: "[", regex: true }, signal())).rejects.toThrow("Invalid regular expression:");
    expect(rg.calls).toEqual([]);
  });

  it("respects gitignore, excludes and hidden paths unless includeIgnored is enabled", async () => {
    execFileSync("git", ["init", "-q", root], { windowsHide: true });
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(join(root, "ignored.txt"), "needle");
    await writeFile(join(root, ".hidden"), "needle");
    await writeFile(join(root, "node_modules", "nested.txt"), "needle");
    await writeFile(join(root, "shown.txt"), "needle");
    const filenames = async (includeIgnored: boolean) => (await searchLocalFiles(root, { query: "needle", includeIgnored }, signal()))
      .matches.map(match => match.path).sort();
    expect(await filenames(false)).toEqual(["shown.txt"]);
    expect(await filenames(true)).toEqual([".hidden", "ignored.txt", "node_modules/nested.txt", "shown.txt"]);
  });

  it("skips binary and oversized files and enforces global and per-file match limits", async () => {
    await writeFile(join(root, "binary"), "needle\0");
    await writeFile(join(root, "large"), "needle " + "x".repeat(1024));
    await writeFile(join(root, "text"), "needle ".repeat(40));
    const query = { query: "needle", maxFileBytes: 1024 };
    expect((await searchLocalFiles(root, query, signal())).matches).toHaveLength(MAX_MATCHES_PER_FILE);
    const result = await searchLocalFiles(root, { ...query, maxMatches: 2 }, signal());
    expect(result).toMatchObject({ truncated: true, truncatedReason: "max_matches" });
    expect(result.matches.map(match => match.path)).toEqual(["text", "text"]);
  });

  it("distinguishes an exact match limit from truncation", async () => {
    await writeFile(join(root, "text"), "first\r\nneedle\r\n");
    expect(await searchLocalFiles(root, { query: "needle", maxMatches: 1 }, signal())).toMatchObject({
      truncated: false, matches: [{ line: 2, column: 1, preview: "needle" }],
    });
  });

  it.each(["../outside", "sub/../x", "/tmp", "C:\\Windows", "a\0b"])("rejects unsafe path %j", async path => {
    await expect(searchLocalFiles(root, { query: "needle", path }, signal())).rejects.toThrow("relative to the project");
    expect(rg.calls).toEqual([]);
  });

  it("rejects explicit symlink traversal and skips symlink entries", async () => {
    const outside = await mkdtemp(join(tmpdir(), "search-outside-"));
    try {
      await writeFile(join(outside, "file"), "needle");
      await symlink(outside, join(root, "link"), "junction");
      await expect(searchLocalFiles(root, { query: "needle", path: "link/file" }, signal())).rejects.toThrow("Symbolic links");
      expect((await searchLocalFiles(root, { query: "needle" }, signal())).matches).toEqual([]);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it("honors abort signals before execution and during regex matching", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(searchLocalFiles(root, { query: "needle" }, controller.signal)).rejects.toThrow(/abort/i);
    await writeFile(join(root, "text"), "a".repeat(100_000) + "!");
    const running = new AbortController();
    const search = searchLocalFiles(root, { query: "^(a+)+$", regex: true }, running.signal);
    const timer = setTimeout(() => running.abort(), 150);
    try { await expect(search).rejects.toThrow(/abort/i); }
    finally { clearTimeout(timer); }
  });

  it("stops a backtracking regex at the deadline", async () => {
    await writeFile(join(root, "text"), "a".repeat(100_000) + "!");
    expect(await searchLocalFiles(root, { query: "^(a+)+$", regex: true, timeoutMs: 500 }, signal()))
      .toMatchObject({ engine: "node", truncated: true, truncatedReason: "timeout" });
  });
});

