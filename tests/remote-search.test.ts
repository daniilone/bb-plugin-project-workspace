import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { searchRemoteFiles } from "../lib/remote-search";
import type { SftpSession } from "../lib/sftp";

const run = promisify(execFile);
const signal = () => new AbortController().signal;

describe("searchRemoteFiles", () => {
  it("rejects traversal at the SSH RPC before connecting", async () => {
    const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
    const { default: plugin } = await import("../server");
    const { bb, harness } = createFakePluginHost({ pluginId: "project-workspace" });
    await plugin(bb);
    await harness.behavior.callRpc("configs_save", { configs: [{ name: "test", host: "example.com", root: "/srv" }] });
    await expect(harness.behavior.callRpc("fs_search", { mount: "test", path: "../outside", query: "needle" }))
      .rejects.toThrow("Path escapes the mount root");
  });

  it("parses rg JSON, preserving the mount-relative path and UTF-16 offsets", async () => {
    const prefix = "\u044f\ud83d\ude00 ";
    const word = "\u043c\u0438\u0440";
    const record = JSON.stringify({ type: "match", data: {
      path: { text: "./sub/file" }, lines: { text: prefix + word + "\n" }, line_number: 3,
      submatches: [{ start: Buffer.byteLength(prefix), end: Buffer.byteLength(prefix + word) }],
    } });
    const output = "rg\n" + record + "\n\0" + "0\n";
    const exec = vi.fn<SftpSession["exec"]>().mockResolvedValue({
      stdout: "base64\n" + Buffer.from(output).toString("base64"), stderr: "", code: 0,
    });
    const abort = signal();
    const result = await searchRemoteFiles({ exec }, "/mnt/root", "/mnt/root/sub", { query: word }, abort);
    expect(result).toMatchObject({ engine: "rg", matches: [{
      path: "sub/file", line: 3, column: 5, endColumn: 8, matchStart: 4, matchEnd: 7, preview: prefix + word,
    }] });
    expect(exec).toHaveBeenCalledWith(expect.stringContaining("command -v rg >/dev/null 2>&1"), {
      signal: abort, timeoutMs: 15_000, maxOutputBytes: 4 * 1024 * 1024,
    });
  });

  it("passes flags as literal queries and quotes shell-sensitive values", async () => {
    const exec = vi.fn<SftpSession["exec"]>().mockResolvedValue({ stdout: "rg\n", stderr: "", code: 1 });
    const folder = "sub ' $HOME";
    await searchRemoteFiles({ exec }, "/my root", "/my root/" + folder, { query: "--help" }, signal());
    let command = exec.mock.calls[0][0];
    expect(command).toContain("cd '/my root'");
    expect(command).toContain("'-e' '--help' '--' './sub '\\'' $HOME'");
    await searchRemoteFiles({ exec }, "/my root", "/my root", { query: "-f '$(touch marker); *" }, signal());
    command = exec.mock.calls[1][0];
    expect(command).toContain("'-e' '-f '\\''$(touch marker); *' '--'");
  });

  it("parses grep NUL-delimited paths, applies regex and limits, and crops long previews", async () => {
    const padding = " ".repeat(500);
    const stdout = "grep\n./sub/a:b\nc\0" + "9:" + padding + "item23 item42\n";
    const exec = vi.fn<SftpSession["exec"]>().mockResolvedValue({ stdout, stderr: "", code: 0 });
    const result = await searchRemoteFiles({ exec }, "/mnt", "/mnt/sub", { query: "ITEM[0-9]+", regex: true, maxMatches: 1 }, signal());
    expect(result).toMatchObject({ engine: "grep", truncated: true, truncatedReason: "max_matches", matches: [
      { path: "sub/a:b\nc", line: 9, column: 501, endColumn: 507 },
    ] });
    const [match] = result.matches;
    expect(match.preview.length).toBeLessThanOrEqual(300);
    expect(match.preview.slice(match.matchStart, match.matchEnd)).toBe("item23");
  });

  it("returns unavailable when the SSH server rejects an exec channel", async () => {
    const exec = vi.fn<SftpSession["exec"]>().mockRejectedValue(new Error("Cannot run command: Channel open failure"));
    const result = await searchRemoteFiles({ exec }, "/root", "/root", { query: "needle" }, signal());
    expect(result).toEqual({ matches: [], truncated: false, engine: "unavailable",
      warning: "Remote content search requires SSH command execution (exec), which is not available on this server." });
    expect(exec).toHaveBeenCalledOnce();
  });

  it("propagates cancellation and distinguishes output limits from exec refusal", async () => {
    const exec = vi.fn<SftpSession["exec"]>().mockRejectedValue(new Error("Command output limit exceeded"));
    expect(await searchRemoteFiles({ exec }, "/root", "/root", { query: "needle" }, signal()))
      .toMatchObject({ truncated: true, truncatedReason: "output_limit" });
    const abort = new AbortController();
    abort.abort();
    await expect(searchRemoteFiles({ exec }, "/root", "/root", { query: "needle" }, abort.signal)).rejects.toThrow(/abort/i);
    expect(exec).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform !== "linux")("runs the actual grep fallback shell with spaces, quotes, and a flag-shaped query", async () => {
    const root = await mkdtemp(join(tmpdir(), "ssh-search-"));
    const sub = "sub ' $HOME";
    try {
      await mkdir(join(root, sub, "node_modules"), { recursive: true });
      await writeFile(join(root, sub, "text"), "prefix --help\n");
      await writeFile(join(root, sub, ".hidden"), "--help");
      await writeFile(join(root, sub, "large"), "--help" + "x".repeat(1024));
      await writeFile(join(root, sub, "binary"), "--help\0");
      await writeFile(join(root, sub, "node_modules", "nested.txt"), "--help");
      await symlink(join(root, sub), join(root, "link"));
      const session: Pick<SftpSession, "exec"> = {
        exec: async (command, options) => {
          // A shell function forces the availability probe down the grep branch.
          const { stdout, stderr } = await run("/bin/sh", ["-c", 'command() { [ "$2" != rg ] && type "$2"; }; ' + command], {
            signal: options?.signal, timeout: options?.timeoutMs, maxBuffer: options?.maxOutputBytes,
          });
          return { stdout, stderr, code: 0 };
        },
      };
      const result = await searchRemoteFiles(session, root, join(root, sub), { query: "--help", maxFileBytes: 1024 }, signal());
      expect(result).toMatchObject({ engine: "grep", matches: [{ path: sub + "/text", line: 1, column: 8 }] });
      await expect(searchRemoteFiles(session, root, join(root, "link"), { query: "--help" }, signal())).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

