// Server-side tmux execution for the SSH FS tmux feature.
//
// Tmux sessions live on the machine running bb (locally), so these commands
// run through the local `tmux` binary. Only the bb server imports this
// module: it depends on Node builtins, while the frontend imports the pure
// helpers from `./tmux`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { shellQuote, type TmuxExecResult } from "./tmux";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileP = promisify(execFile);

/** Run one `tmux` command locally; never throws, reports exit code + output. */
export async function runTmux(args: string[]): Promise<TmuxExecResult> {
  try {
    const { stdout, stderr } = await execFileP("tmux", args, { encoding: "utf8" });
    return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (error) {
    const raw = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    // execFile reports a missing binary as ENOENT (`error.code === "ENOENT"`),
    // which carries no shell "command not found" line. Normalize it to the
    // shell wording so every caller recognizes a missing tmux from one message.
    if (raw.code === "ENOENT") {
      return { code: 127, stdout: "", stderr: "tmux: command not found" };
    }
    const code = typeof raw.code === "number" ? raw.code : 1;
    const stdout = typeof raw.stdout === "string" ? raw.stdout : "";
    const stderr = typeof raw.stderr === "string" ? raw.stderr : String(error ?? "");
    return { code, stdout, stderr };
  }
}

/** Per-create temp files: optional askpass helper + connection marker. */
export interface ConnectProbe {
  /** Temp directory holding the files; remove with `removeConnectProbe`. */
  dir: string;
  /** Single-use askpass helper that prints the stored secret, when one exists. */
  askpass: string | undefined;
  /** Touched by the pane's `ssh` via `LocalCommand` once authentication succeeds. */
  marker: string;
}

/**
 * Create the temp state for one `tmux_create`: an askpass helper (so the pane's
 * `ssh` can answer a password/passphrase prompt nobody is watching yet) and a
 * marker file that `ssh` touches locally after a successful login.
 */
export function createConnectProbe(secret: string | undefined): ConnectProbe {
  const dir = mkdtempSync(join(tmpdir(), "sshfs-connect-"));
  chmodSync(dir, 0o700);
  const marker = join(dir, "connected");
  let askpass: string | undefined;
  if (secret !== undefined && secret !== "") {
    askpass = join(dir, "askpass");
    writeFileSync(askpass, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(secret)}\n`, { mode: 0o700 });
    chmodSync(askpass, 0o700);
  }
  return { dir, askpass, marker };
}

/** Whether the pane's `ssh` has authenticated (its `LocalCommand` ran). */
export function connectProbeReady(probe: ConnectProbe): boolean {
  return existsSync(probe.marker);
}

/** Best-effort removal of a probe directory and everything in it. */
export function removeConnectProbe(probe: ConnectProbe): void {
  try {
    rmSync(probe.dir, { recursive: true, force: true });
  } catch {
    // Temp dir; a leftover copy is harmless.
  }
}
