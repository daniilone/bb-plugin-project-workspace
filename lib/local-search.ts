import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import {
  DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_MATCHES, DEFAULT_SEARCH_EXCLUDES, DEFAULT_TIMEOUT_MS,
  fileSearchOptionsSchema, MAX_LINE_PREVIEW_CHARS, MAX_MATCHES_PER_FILE,
  type FileSearchInput, type FileSearchMatch, type FileSearchOptions, type FileSearchResult,
} from "./file-search-contract";

const run = promisify(execFile);
const MAX_FILES = 10_000;
const BATCH_SIZE = 16;
export const SEARCH_OUTPUT_LIMIT = 4 * 1024 * 1024;

export function parseSearchOptions(input: FileSearchInput) {
  const parsed = fileSearchOptionsSchema.parse(input);
  const options = { ...parsed, query: parsed.query.replace(/\r\n/g, "\n") };
  if (options.regex) {
    try { new RegExp(options.query, options.caseSensitive ? "u" : "iu"); }
    catch (error) { throw new Error("Invalid regular expression: " + (error as Error).message); }
  }
  return {
    ...options,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxMatches: options.maxMatches ?? DEFAULT_MAX_MATCHES,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

export function rgSearchArgs(options: ReturnType<typeof parseSearchOptions>): string[] {
  return [
    "--json", "--no-config", "--line-number", "--column",
    "--max-filesize", String(options.maxFileBytes), "--max-count", String(MAX_MATCHES_PER_FILE),
    ...(options.query.includes("\n") ? ["--multiline"] : []),
    ...(options.regex ? [] : ["--fixed-strings"]),
    ...(options.caseSensitive ? ["--case-sensitive"] : ["--ignore-case"]),
    ...(options.includeIgnored
      ? ["--hidden", "--no-ignore"]
      : DEFAULT_SEARCH_EXCLUDES.flatMap(name => ["--glob", "!" + name + "/**", "--glob", "!**/" + name + "/**"])),
    "-e", options.query, "--", ".",
  ];
}

export function textLine(value: string): string {
  return value.replace(/\r?\n$/, "");
}

export function previewMatch(path: string, line: number, text: string, start: number, end: number): FileSearchMatch {
  const length = Math.min(end - start, MAX_LINE_PREVIEW_CHARS);
  let offset = Math.max(0, Math.min(start - Math.floor((MAX_LINE_PREVIEW_CHARS - length) / 2), text.length - MAX_LINE_PREVIEW_CHARS));
  // Keep the preview boundaries outside surrogate pairs.
  if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset])) offset--;
  let limit = offset + MAX_LINE_PREVIEW_CHARS;
  if (limit < text.length && /[\uDC00-\uDFFF]/.test(text[limit])) limit--;
  const preview = text.slice(offset, limit);
  return {
    path, line, column: start + 1, endColumn: end + 1, preview,
    matchStart: start - offset, matchEnd: Math.min(end - offset, preview.length),
  };
}

export class SearchMatches {
  readonly matches: FileSearchMatch[] = [];
  private readonly counts = new Map<string, number>();
  private overflow = false;

  constructor(private readonly maxMatches: number) {}

  add(match: FileSearchMatch): boolean {
    const count = this.counts.get(match.path) ?? 0;
    if (count >= MAX_MATCHES_PER_FILE) return true;
    if (this.matches.length >= this.maxMatches) {
      this.overflow = true;
      return false;
    }
    this.counts.set(match.path, count + 1);
    this.matches.push(match);
    return true;
  }

  result(engine: FileSearchResult["engine"], reason?: FileSearchResult["truncatedReason"]): FileSearchResult {
    const truncatedReason = reason ?? (this.overflow ? "max_matches" : undefined);
    return { engine, matches: this.matches, truncated: truncatedReason !== undefined, ...(truncatedReason && { truncatedReason }) };
  }
}

function rgBytes(value: { text?: string; bytes?: string }): Buffer {
  return value.bytes !== undefined ? Buffer.from(value.bytes, "base64") : Buffer.from(value.text ?? "");
}

export function collectRgMatches(stdout: string, output: SearchMatches, resolvePath: (path: string) => string | undefined) {
  for (const record of stdout.split("\n")) {
    if (!record) continue;
    const event = JSON.parse(record);
    if (event.type !== "match") continue;
    const { path, lines, line_number, submatches } = event.data;
    const name = resolvePath(rgBytes(path).toString("utf8"));
    if (!name) continue;
    const bytes = rgBytes(lines);
    const line = textLine(bytes.toString("utf8"));
    for (const { start, end } of submatches.slice(0, MAX_MATCHES_PER_FILE)) {
      const first = Math.min(line.length, bytes.subarray(0, start).toString("utf8").length);
      const last = Math.min(line.length, bytes.subarray(0, end).toString("utf8").length);
      if (!output.add(previewMatch(name, line_number, line, first, last))) return;
    }
  }
}

export function searchResultPath(path: string): string | undefined {
  const name = path.replace(/^\.\//, "");
  if (!name || name.split("/").some(part => !part || part === "." || part === ".." || part.includes("\0"))) return;
  return name;
}

type SearchLine = { path: string; line: number; text: string; file?: boolean };
type SearchRow = SearchLine & { start: number; end: number };

// Also executed inside a worker so a backtracking expression can be interrupted.
function matchLines(lines: SearchLine[], options: FileSearchOptions, limit: number, perFile: number) {
  const query = options.regex ? options.query : options.query.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&");
  const multiline = options.query.includes("\n");
  const pattern = new RegExp(query, options.caseSensitive ? "gu" : "giu");
  const counts = new Map<string, number>();
  const matches: SearchRow[] = [];
  for (const item of lines) {
    let count = counts.get(item.path) ?? 0;
    if (multiline && item.file) {
      const normalized = item.text.replace(/\r\n/g, "\n");
      pattern.lastIndex = 0;
      let line = item.line;
      let lineStart = 0;
      let cursor = 0;
      while (count < perFile) {
        const match = pattern.exec(normalized);
        if (!match) break;
        while (cursor < match.index) {
          const next = normalized.indexOf("\n", cursor);
          if (next < 0 || next >= match.index) break;
          line++;
          lineStart = next + 1;
          cursor = next + 1;
        }
        const matchEnd = pattern.lastIndex;
        const endLineBreak = normalized.indexOf("\n", matchEnd);
        const snippet = normalized.slice(lineStart, endLineBreak < 0 ? undefined : endLineBreak);
        matches.push({ path: item.path, line, text: snippet, start: match.index - lineStart, end: matchEnd - lineStart });
        if (matches.length >= limit) return matches;
        counts.set(item.path, ++count);
        if (match[0].length === 0) {
          const code = normalized.codePointAt(pattern.lastIndex);
          pattern.lastIndex += code !== undefined && code > 0xffff ? 2 : 1;
        }
      }
      continue;
    }
    let offset = 0;
    let line = item.line;
    do {
      const newline = item.file ? item.text.indexOf("\n", offset) : -1;
      const text = newline < 0 ? item.text.slice(offset) : item.text.slice(offset, newline).replace(/\r$/, "");
      pattern.lastIndex = 0;
      while (count < perFile) {
        const match = pattern.exec(text);
        if (!match) break;
        matches.push({ path: item.path, line, text, start: match.index, end: pattern.lastIndex });
        if (matches.length >= limit) return matches;
        counts.set(item.path, ++count);
        if (match[0].length === 0) {
          const code = text.codePointAt(pattern.lastIndex);
          pattern.lastIndex += code !== undefined && code > 0xffff ? 2 : 1;
        }
      }
      if (newline < 0) break;
      offset = newline + 1;
      line++;
    } while (offset < item.text.length && count < perFile);
  }
  return matches;
}

export class SearchTimeout extends Error {}

export function createLineMatcher(options: ReturnType<typeof parseSearchOptions>, deadline: number, signal: AbortSignal) {
  const worker = options.regex ? new Worker(
    "const { parentPort, workerData } = require('node:worker_threads');" +
      "const match = (" + matchLines.toString() + ");" +
      "parentPort.on('message', lines => parentPort.postMessage(match(lines, workerData.options, workerData.limit, workerData.perFile)));",
    { eval: true, workerData: { options, limit: options.maxMatches + 1, perFile: MAX_MATCHES_PER_FILE } },
  ) : undefined;
  worker?.on("error", () => {});
  return {
    async collect(lines: SearchLine[], output: SearchMatches): Promise<boolean> {
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw new SearchTimeout();
      let matches: SearchRow[];
      if (!worker) matches = matchLines(lines, options, options.maxMatches + 1, MAX_MATCHES_PER_FILE);
      else {
        matches = await new Promise<SearchRow[]>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            worker.off("message", onMessage);
            worker.off("error", onError);
          };
          const onMessage = (rows: SearchRow[]) => { cleanup(); resolve(rows); };
          const onError = (err: Error) => { cleanup(); reject(err); };
          const abort = () => { cleanup(); reject(signal.reason); };
          const timer = setTimeout(() => { cleanup(); reject(new SearchTimeout()); }, Math.max(0, deadline - Date.now()));
          signal.addEventListener("abort", abort, { once: true });
          worker.once("message", onMessage);
          worker.once("error", onError);
          worker.postMessage(lines);
        });
      }
      for (const row of matches) {
        if (!output.add(previewMatch(row.path, row.line, row.text, row.start, row.end))) return false;
      }
      return true;
    },
    close() { return worker?.terminate(); },
  };
}

function validSegment(part: string): boolean {
  return !!part && part !== "." && part !== ".." && !part.includes("\0") &&
    (process.platform !== "win32" || (!/[\\:]/.test(part) && !/[. ]$/.test(part)));
}

function excluded(parts: string[], options: FileSearchOptions): boolean {
  return !options.includeIgnored && parts.some(part =>
    part.startsWith(".") || DEFAULT_SEARCH_EXCLUDES.some(name => name === part));
}

async function safeStat(base: string, parts: string[]) {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new Error("Symbolic links cannot be searched.");
  }
  const actual = await realpath(path);
  const rel = relative(base, actual);
  if (relative(path, actual) || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error("Search path escapes the project folder.");
  }
  return lstat(actual);
}

async function* walk(base: string, parts: string[], options: FileSearchOptions, check: () => void): AsyncGenerator<string> {
  const dir = await opendir(join(base, ...parts));
  for await (const entry of dir) {
    check();
    const child = [...parts, entry.name];
    if (!validSegment(entry.name) || excluded([entry.name], options)) continue;
    let stat;
    try { stat = await safeStat(base, child); } catch { continue; }
    if (stat.isDirectory()) yield* walk(base, child, options, check);
    else if (stat.isFile()) yield child.join("/");
  }
}

async function* candidates(base: string, parts: string[], directory: boolean, options: FileSearchOptions,
  check: () => void, commandOptions: () => { timeout: number; signal: AbortSignal; windowsHide: true }) {
  const scope = parts.join("/");
  if (!options.includeIgnored) {
    try {
      const { stdout } = await run("git", ["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", scope || "."], {
        ...commandOptions(), cwd: base, maxBuffer: SEARCH_OUTPUT_LIMIT,
      });
      // A project may start below the actual Git root. Git reports names relative to cwd.
      for (const name of new Set(stdout.split("\0"))) {
        if (!name || excluded(name.split("/"), options)) continue;
        if (!scope || name === scope || (directory && name.startsWith(scope + "/"))) yield name;
      }
      return;
    } catch (error) {
      check();
      if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
    }
  }
  if (directory) yield* walk(base, parts, options, check);
  else yield scope;
}

async function readLines(base: string, name: string, maxBytes: number): Promise<SearchLine[]> {
  const parts = name.split("/");
  if (!parts.every(validSegment)) return [];
  try {
    const stat = await safeStat(base, parts);
    if (!stat.isFile() || stat.size > maxBytes) return [];
    const file = await open(join(base, ...parts), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await file.stat()).isFile()) return [];
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxBytes || buffer.subarray(0, Math.min(length, 8192)).includes(0)) return [];
      return length ? [{ path: name, line: 1, text: buffer.subarray(0, length).toString("utf8"), file: true }] : [];
    } finally { await file.close(); }
  } catch { return []; }
}

export async function searchLocalFiles(cwd: string, input: FileSearchInput, signal: AbortSignal): Promise<FileSearchResult> {
  signal.throwIfAborted();
  const options = parseSearchOptions(input);
  const deadline = Date.now() + options.timeoutMs;
  const check = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new SearchTimeout();
  };
  const path = options.path === "." ? "" : options.path;
  const parts = path ? path.split("/") : [];
  if (isAbsolute(path) || win32.isAbsolute(path) || !parts.every(validSegment)) {
    throw new Error("Expected a path relative to the project folder.");
  }

  const base = await realpath(cwd);
  const stat = await safeStat(base, parts);
  const out = new SearchMatches(options.maxMatches);
  if (excluded(parts, options) || (!stat.isFile() && !stat.isDirectory())) return out.result("node");
  const commandOptions = () => ({ windowsHide: true as const, signal, timeout: Math.max(1, deadline - Date.now()) });
  const dir = stat.isDirectory();
  const args = rgSearchArgs(options);
  if (parts.length) args[args.length - 1] = "./" + parts.join("/");
  const rgPath = (name: string) => searchResultPath(process.platform === "win32" ? name.replaceAll("\\", "/") : name);
  let engine: FileSearchResult["engine"] = "rg";
  try {
    let stdout: string | undefined;
    check();
    try {
      ({ stdout } = await run("rg", args, { ...commandOptions(), cwd: base, maxBuffer: SEARCH_OUTPUT_LIMIT }));
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; stdout?: string };
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        const partial = failure.stdout ?? "";
        collectRgMatches(partial.slice(0, partial.lastIndexOf("\n") + 1), out, rgPath);
        return out.result(engine, "output_limit");
      }
      if (failure.killed) return out.result(engine, "timeout");
      if (Number(failure.code) === 1) stdout = failure.stdout ?? "";
    }
    check();
    if (stdout !== undefined) {
      collectRgMatches(stdout, out, rgPath);
      return out.result(engine);
    }

    engine = "node";
    let scannedFiles = 0;
    const matcher = createLineMatcher(options, deadline, signal);
    try {
      let batch: string[] = [];
      const scan = async () => {
        check();
        const lines = await Promise.all(batch.map(name => readLines(base, name, options.maxFileBytes)));
        return matcher.collect(lines.flat(), out);
      };
      for await (const name of candidates(base, parts, dir, options, check, commandOptions)) {
        check();
        if (scannedFiles === MAX_FILES) {
          if (batch.length && !(await scan())) return { ...out.result(engine), scannedFiles };
          return { ...out.result(engine, "max_files"), scannedFiles };
        }
        scannedFiles++;
        batch.push(name);
        if (batch.length < BATCH_SIZE) continue;
        if (!(await scan())) return { ...out.result(engine), scannedFiles };
        batch = [];
      }
      if (batch.length) await scan();
      return { ...out.result(engine), scannedFiles };
    } finally { await matcher.close(); }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SearchTimeout) return out.result(engine, "timeout");
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return out.result(engine, "output_limit");
    throw error;
  }
}

