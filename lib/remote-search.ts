import { posix } from "node:path";
import { DEFAULT_SEARCH_EXCLUDES, MAX_MATCHES_PER_FILE, type FileSearchInput, type FileSearchResult } from "./file-search-contract";
import {
  collectRgMatches, createLineMatcher, parseSearchOptions, rgSearchArgs, searchResultPath,
  SEARCH_OUTPUT_LIMIT, SearchMatches, SearchTimeout, textLine,
} from "./local-search";
import type { SftpSession } from "./sftp";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const commandArgs = (args: string[]) => args.map(quote).join(" ");
const unavailable: FileSearchResult = {
  matches: [], truncated: false, engine: "unavailable",
  warning: "Remote content search requires SSH command execution (exec), which is not available on this server.",
};

function grepCommand(target: string, options: ReturnType<typeof parseSearchOptions>): string {
  const prune = options.includeIgnored ? [] : ["(", "-name", ".*", ...DEFAULT_SEARCH_EXCLUDES.flatMap(name => ["-o", "-name", name]), ")", "!", "-path", ".", "-prune", "-o"];
  const find = commandArgs([
    target, ...prune, "-type", "f", "!", "-size", "+" + options.maxFileBytes + "c",
    "-exec", "sh", "-c", 'grep "$@"; code=$?; [ "$code" -le 1 ]', "search-grep",
    "-rnIH", "-Z", "-m", String(MAX_MATCHES_PER_FILE), options.regex ? "-E" : "-F",
    ...(options.caseSensitive ? [] : ["-i"]),
    ...(options.includeIgnored ? [] : DEFAULT_SEARCH_EXCLUDES.map(name => "--exclude-dir=" + name)),
    "-e", options.query, "--", "{}", "+",
  ]);
  return "find " + find;
}

function grepLines(stdout: string) {
  const lines = [];
  let offset = 0;
  // grep -Z terminates filenames with NUL, so colons and newlines in filenames remain unambiguous.
  while (offset < stdout.length) {
    const delimiter = stdout.indexOf("\0", offset);
    if (delimiter < 0) break;
    const newline = stdout.indexOf("\n", delimiter + 1);
    const record = stdout.slice(delimiter + 1, newline < 0 ? undefined : newline + 1);
    const numberEnd = record.indexOf(":");
    const path = searchResultPath(stdout.slice(offset, delimiter));
    const line = Number(record.slice(0, numberEnd));
    if (path && numberEnd > 0 && Number.isSafeInteger(line) && line > 0) {
      lines.push({ path, line, text: textLine(record.slice(numberEnd + 1)) });
    }
    if (newline < 0) break;
    offset = newline + 1;
  }
  return lines;
}

export async function searchRemoteFiles(
  session: Pick<SftpSession, "exec">, root: string, target: string, input: FileSearchInput, signal: AbortSignal,
): Promise<FileSearchResult> {
  signal.throwIfAborted();
  const options = parseSearchOptions(input);
  const deadline = Date.now() + options.timeoutMs;
  const relative = posix.relative(root, target);
  if (relative && !searchResultPath(relative)) throw new Error("Search path escapes the mount root.");
  const parts = relative ? relative.split("/") : [];
  const out = new SearchMatches(options.maxMatches);
  if (!options.includeIgnored && parts.some(part => part.startsWith(".") || DEFAULT_SEARCH_EXCLUDES.some(name => name === part))) {
    return out.result("rg");
  }
  const scope = relative ? "./" + relative : ".";
  const args = rgSearchArgs(options);
  args[args.length - 1] = scope;
  const linkChecks = parts.map((_, index) => "[ ! -L " + quote("./" + parts.slice(0, index + 1).join("/")) + " ]");
  const search = options.query.includes("\n")
    ? "if command -v rg >/dev/null 2>&1; then printf 'rg\\n'; rg " + commandArgs(args) + "; else printf 'multiline-unavailable\\n'; fi"
    : "if command -v rg >/dev/null 2>&1; then printf 'rg\\n'; rg " + commandArgs(args) +
      "; else printf 'grep\\n'; " + grepCommand(scope, options) + "; fi";
  // SSH's exec implementation decodes each chunk separately. ASCII transport prevents
  // a split UTF-8 sequence from corrupting a path, line, or ripgrep byte offset.
  const body = "cd " + quote(root) + " && " + [...linkChecks, "{ " + search + "; }"].join(" && ");
  const command = "if command -v base64 >/dev/null 2>&1; then printf 'base64\\n'; " +
    "{ " + body + "; printf '\\000%s\\n' \"$?\"; } | base64; else " + body + "; fi";

  if (typeof session.exec !== "function") return unavailable;
  let engine: FileSearchResult["engine"] = "rg";
  try {
    let { stdout, stderr, code } = await session.exec(command, { signal, timeoutMs: options.timeoutMs, maxOutputBytes: SEARCH_OUTPUT_LIMIT });
    signal.throwIfAborted();
    if (stdout.startsWith("base64\n")) {
      stdout = Buffer.from(stdout.slice(7), "base64").toString("utf8");
      const trailer = /\0(\d+)\n$/.exec(stdout);
      if (!trailer) throw new Error("Incomplete SSH search output.");
      stdout = stdout.slice(0, trailer.index);
      code = Number(trailer[1]);
    }
    if (stdout.startsWith("multiline-unavailable\n") || stdout.startsWith("multiline-unavailable\r\n")) {
      return {
        matches: [], truncated: false, engine: "unavailable",
        warning: "Multiline search on the server requires ripgrep (rg), which is not installed on this server.",
      };
    }
    const header = /^(rg|grep)\r?\n/.exec(stdout);
    if (!header || (code !== 0 && !(header[1] === "rg" && code === 1))) {
      throw new Error(stderr.trim() || "Remote search command failed.");
    }

    engine = header[1] === "rg" ? "rg" : "grep";
    const records = stdout.slice(header[0].length);
    if (engine === "rg") collectRgMatches(records, out, searchResultPath);
    else {
      const matcher = createLineMatcher(options, deadline, signal);
      try { await matcher.collect(grepLines(records), out); }
      finally { await matcher.close(); }
    }
    return out.result(engine);
  } catch (error) {
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    if (/cannot run command:|exec.*(?:unavailable|unsupported|not supported|disabled|denied|failure)|(?:open|opening).*exec.*channel|sftp[- ]only/i.test(message)) {
      return unavailable;
    }
    if (error instanceof SearchTimeout || message === "Command timed out") return out.result(engine, "timeout");
    if (message === "Command output limit exceeded") return out.result(engine, "output_limit");
    throw error;
  }
}

