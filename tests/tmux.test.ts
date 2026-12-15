// Unit tests for lib/tmux.ts and lib/tmux-server.ts probe helpers: no SSH,
// no tmux binary needed.
import { describe, expect, it } from "vitest";
import {
  buildTmuxChatPrompt,
  isTmuxMissing,
  isTmuxSessionGone,
  parseTmuxList,
  shellQuote,
  TMUX_MISSING_MESSAGE,
  tmuxSessionNameForHost,
  type TmuxExecResult,
} from "../lib/tmux";
import {
  connectProbeReady,
  createConnectProbe,
  removeConnectProbe,
} from "../lib/tmux-server";
import { execFileSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";

const exec = (result: Partial<TmuxExecResult>): TmuxExecResult => ({
  stdout: "",
  stderr: "",
  code: 0,
  ...result,
});

describe("tmuxSessionNameForHost", () => {
  it("replaces dots with underscores", () => {
    expect(tmuxSessionNameForHost("db.prod.example")).toBe("db_prod_example");
    expect(tmuxSessionNameForHost("10.0.0.5")).toBe("10_0_0_5");
  });
  it("also replaces colons and trims whitespace", () => {
    expect(tmuxSessionNameForHost("::1")).toBe("_1");
    expect(tmuxSessionNameForHost("  my-host  ")).toBe("my-host");
  });
  it("falls back to sshfs for an empty host", () => {
    expect(tmuxSessionNameForHost("")).toBe("project-workspace");
    expect(tmuxSessionNameForHost("   ")).toBe("project-workspace");
  });
});

describe("shellQuote", () => {
  it("wraps plain names in single quotes", () => {
    expect(shellQuote("prod")).toBe("'prod'");
  });
  it("escapes embedded single quotes", () => {
    expect(shellQuote("it's fine")).toBe("'it'\\''s fine'");
  });
});

describe("parseTmuxList", () => {
  it("parses multiple sessions", () => {
    const result = parseTmuxList(
      exec({
        stdout: "prod:3:1:1700000000\nstage:1:0:1700000005\n",
      }),
    );
    expect(result).toEqual([
      { name: "prod", windows: 3, attached: true, createdAt: 1700000000000, ssh: false, health: "unknown" },
      { name: "stage", windows: 1, attached: false, createdAt: 1700000005000, ssh: false, health: "unknown" },
    ]);
  });
  it("marks sessions whose live pane still runs ssh", () => {
    const result = parseTmuxList(
      exec({ stdout: "dev-127:1:0:1700000000\nsit_111:1:1:1700000005\n" }),
      exec({
        stdout: [
          "dev-127:ssh:0",
          "sit_111:bash:0",
          "sit_111:ssh:1",
        ].join("\n"),
      }),
    );
    expect(result.map((session) => session.ssh)).toEqual([true, false]);
    // A live ssh pane is connected; a session left with only a dead pane is
    // disconnected, not idle.
    expect(result.map((session) => session.health)).toEqual(["connected", "disconnected"]);
  });
  it("reports idle for a live local shell with no ssh pane", () => {
    const result = parseTmuxList(
      exec({ stdout: "scratch:1:0:1700000000\n" }),
      exec({ stdout: "scratch:bash:0" }),
    );
    expect(result[0]?.health).toBe("idle");
  });
  it("keeps health unknown when the pane listing fails", () => {
    const result = parseTmuxList(
      exec({ stdout: "dev-127:1:0:1700000000\n" }),
      exec({ code: 1, stderr: "no server running" }),
    );
    expect(result[0]?.ssh).toBe(false);
    expect(result[0]?.health).toBe("unknown");
  });
  it("returns an empty list when there is no tmux server", () => {
    expect(
      parseTmuxList(exec({ code: 1, stderr: "no server running on /tmp/tmux-1000/default" })),
    ).toEqual([]);
    expect(
      parseTmuxList(exec({ code: 1, stderr: "error connecting to /tmp/tmux-1000/default: No such file" })),
    ).toEqual([]);
    expect(parseTmuxList(exec({ code: 1, stdout: "", stderr: "" }))).toEqual([]);
  });
  it("throws when tmux is missing", () => {
    expect(() =>
      parseTmuxList(exec({ code: 127, stderr: "bash: tmux: command not found" })),
    ).toThrow(/tmux is not installed/);
  });
  it("throws on genuine tmux errors", () => {
    expect(() =>
      parseTmuxList(exec({ code: 1, stderr: "ambiguous session: foo" })),
    ).toThrow(/ambiguous session/);
  });
});

describe("isTmuxMissing", () => {
  it("detects the normalized ENOENT wording", () => {
    expect(isTmuxMissing(exec({ code: 127, stderr: "tmux: command not found" }))).toBe(true);
  });
  it("detects shell 'command not found'", () => {
    expect(isTmuxMissing(exec({ code: 127, stderr: "bash: tmux: command not found" }))).toBe(true);
  });
  it("is false for successful runs and genuine errors", () => {
    expect(isTmuxMissing(exec({ code: 0, stderr: "" }))).toBe(false);
    expect(isTmuxMissing(exec({ code: 1, stderr: "ambiguous session: foo" }))).toBe(false);
  });
  it("parseTmuxList throws the shared missing message", () => {
    expect(() => parseTmuxList(exec({ code: 127, stderr: "tmux: command not found" }))).toThrow(
      TMUX_MISSING_MESSAGE,
    );
  });
});

describe("isTmuxSessionGone", () => {  it("returns true for no-server-running and can't-find-session errors", () => {
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "no server running on /tmp/tmux-1000/default" })).toBe(true);
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "can't find session: foo" })).toBe(true);
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "no sessions" })).toBe(true);
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "no such session" })).toBe(true);
  });
  it("returns false for genuine tmux errors and successful runs", () => {
    expect(isTmuxSessionGone({ code: 0, stdout: "", stderr: "" })).toBe(false);
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "ambiguous session: foo" })).toBe(false);
    expect(isTmuxSessionGone({ code: 1, stdout: "", stderr: "some other error" })).toBe(false);
  });
});

describe("createConnectProbe", () => {
  it.skipIf(process.platform === "win32")("creates a 0700 directory and an askpass that prints the secret", () => {
    const probe = createConnectProbe("p@ss'word");
    try {
      expect(statSync(probe.dir).mode & 0o777).toBe(0o700);
      expect(statSync(probe.askpass!).mode & 0o777).toBe(0o700);
      expect(connectProbeReady(probe)).toBe(false);
      const out = execFileSync(probe.askpass!, { encoding: "utf8" });
      expect(out).toBe("p@ss'word\n");
    } finally {
      removeConnectProbe(probe);
    }
    expect(existsSync(probe.dir)).toBe(false);
  });
  it("writes no askpass when there is no secret", () => {
    const probe = createConnectProbe(undefined);
    try {
      expect(probe.askpass).toBeUndefined();
      expect(connectProbeReady(probe)).toBe(false);
    } finally {
      removeConnectProbe(probe);
    }
    expect(existsSync(probe.dir)).toBe(false);
  });
  it("connectProbeReady turns true once the marker is touched", () => {
    const probe = createConnectProbe("x");
    try {
      expect(connectProbeReady(probe)).toBe(false);
      writeFileSync(probe.marker, "");
      expect(connectProbeReady(probe)).toBe(true);
    } finally {
      removeConnectProbe(probe);
    }
  });
});

describe("buildTmuxChatPrompt", () => {
  it("names only the tmux session and the tmux workflow", () => {
    const prompt = buildTmuxChatPrompt({ session: "dev-127" });
    expect(prompt).toContain('"dev-127"');
    expect(prompt).toContain("tmux capture-pane -p -t 'dev-127' -S -60");
    expect(prompt).toContain("tmux send-keys -t 'dev-127' -l");
    expect(prompt).toContain("Do NOT open a new SSH connection");
  });
  it("leaks no connection details", () => {
    // Regression guard: host, user, port, and mount names must never reach the
    // prompt — only the tmux session name identifies the target.
    const prompt = buildTmuxChatPrompt({ session: "dev-127" });
    for (const secret of ["10.0.7.127", "devops@", ":2222", "mount ", "password"]) {
      expect(prompt).not.toContain(secret);
    }
  });
});
