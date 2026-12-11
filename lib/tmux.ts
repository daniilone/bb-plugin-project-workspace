// tmux session helpers used by the SSH FS tmux feature.
//
// Tmux sessions live on the machine running bb (locally), not on the remote
// SSH host. `tmux list-sessions` / `new-session` / `kill-session` are run
// through `tmux` on the local machine, so `tmux ls` and `tmux attach -t
// <name>` outside bb show and reach the same sessions listed in the SSH FS
// page. Inside a tmux tab, the pane runs `ssh` to the mount's host.
/**
 * Connection health of a tmux session's pane, derived from `list-panes`:
 * - `connected`: a live pane whose foreground process is still `ssh`.
 * - `disconnected`: a pane exited while `remain-on-exit` held it (the ssh
 *   connection dropped or was closed) — the session survives, ssh does not.
 * - `idle`: a live session with no `ssh` pane (a plain local shell).
 * - `unknown`: the pane listing was unavailable, so health cannot be told.
 */
export type TmuxHealth = "connected" | "disconnected" | "idle" | "unknown";

/** One tmux session as reported by `tmux list-sessions`. */
export interface TmuxSession {
  /** Unique session name on the host. */
  name: string;
  /** Number of windows in the session. */
  windows: number;
  /** Whether a client is currently attached to the session. */
  attached: boolean;
  /** Creation time in ms since epoch, or null when unparseable. */
  createdAt: number | null;
  /** True when the pane's foreground process is still `ssh` (connected to the mount's host). */
  ssh: boolean;
  /** Coarse connection health of the session's pane (see `TmuxHealth`). */
  health: TmuxHealth;
}

/** Result of running one command over SSH. */
export interface TmuxExecResult {
  stdout: string;
  stderr: string;
  /** Exit code of the command, or null when unavailable. */
  code: number | null;
}

/** Derive a tmux session name from a mount's `host` field. */
export function tmuxSessionNameForHost(host: string): string {
  const name = host.trim().replace(/[.:]+/g, "_").replace(/\s+/g, "_");
  return name.length > 0 ? name : "project-workspace";
}

/** Single-quote a value for safe interpolation into a shell command line. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Message thrown when the local `tmux` binary cannot be found. */
export const TMUX_MISSING_MESSAGE = "tmux is not installed on this host";

/**
 * Whether a failed tmux command means the `tmux` binary is missing. Covers the
 * shell wording (`command not found`), a normalized ENOENT (see `runTmux`), and
 * similar "not found"/"not installed" reports.
 */
const TMUX_MISSING_RE = /command not found|not installed|not found|enoent/i;

export function isTmuxMissing(result: TmuxExecResult): boolean {
  return result.code !== 0 && TMUX_MISSING_RE.test(result.stderr ?? "");
}

/**
 * Parse `tmux list-sessions -F '#{session_name}:#{session_windows}:#{session_attached}:#{session_created}'`
 * output, augmented with `tmux list-panes -a -F
 * '#{session_name}:#{pane_current_command}:#{pane_dead}'` when given.
 * Returns an empty list when there is no tmux server (the common first-use
 * case on a host). Throws on genuine command errors.
 *
 * A session is marked `ssh: true` when any of its panes is alive and its
 * foreground command is `ssh` — the state `tmux_create` leaves behind, and
 * the only sessions the "chat about this host" action offers. Its `health`
 * also distinguishes a live ssh pane (`connected`) from a pane that exited
 * under `remain-on-exit` after a network drop (`disconnected`).
 */
export function parseTmuxList(result: TmuxExecResult, panes?: TmuxExecResult): TmuxSession[] {
  const { code, stdout, stderr } = result;
  if (code !== 0) {
    const message = (stderr ?? "").trim();
    if (message === "") return [];
    const low = message.toLowerCase();
    if (/no server running|error connecting to|no sessions?|no tmux server/.test(low)) {
      return [];
    }
    if (isTmuxMissing(result)) {
      throw new Error(TMUX_MISSING_MESSAGE);
    }
    throw new Error(`tmux list-sessions failed (exit ${code}): ${message}`);
  }

  const paneInfo = parsePaneInfo(panes);
  const sessions: TmuxSession[] = [];
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const [name, windowsRaw, attachedRaw, createdRaw] = line.split(":");
    if (!name) continue;
    const windows = Number(windowsRaw);
    const created = createdRaw === undefined ? null : Number(createdRaw) * 1000;
    const info = paneInfo.get(name);
    const ssh = info?.ssh === true;
    const health: TmuxHealth =
      info === undefined
        ? "unknown"
        : ssh
          ? "connected"
          : info.dead
            ? "disconnected"
            : "idle";
    sessions.push({
      name,
      windows: Number.isFinite(windows) ? windows : 0,
      attached: attachedRaw === "1",
      createdAt: Number.isFinite(created) ? created : null,
      ssh,
      health,
    });
  }
  return sessions;
}

/** Per-session pane signals: whether a live `ssh` pane exists and whether any pane died. */
function parsePaneInfo(result: TmuxExecResult | undefined): Map<string, { ssh: boolean; dead: boolean }> {
  const info = new Map<string, { ssh: boolean; dead: boolean }>();
  if (result === undefined || result.code !== 0) return info;
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    const [name, command, dead] = line.split(":");
    if (!name || command === undefined) continue;
    const entry = info.get(name) ?? { ssh: false, dead: false };
    if (dead === "1") entry.dead = true;
    else if (command === "ssh") entry.ssh = true;
    info.set(name, entry);
  }
  return info;
}

/**
 * Whether a failed tmux command means "the session/server is already gone"
 * (not a genuine error). Used to make delete idempotent: a manually closed
 * session or a stopped tmux server reads as "already deleted", not a failure.
 */
const TMUX_GONE_RE = /no server running|error connecting to|can't find session|no sessions?|no such session|session not found/i;

export function isTmuxSessionGone(result: TmuxExecResult): boolean {
  return result.code !== 0 && TMUX_GONE_RE.test(result.stderr ?? "");
}

export interface TmuxChatTarget {
  /**
   * The local tmux session already running `ssh` to the host. This is the only
   * detail the prompt carries: host, port, user, and mount names stay out of
   * it so they are never sent to the model.
   */
  session: string;
}

/**
 * Build the prompt that starts a BB thread which talks to an SSH host through
 * an existing local tmux session (the ssh-remote-tmux workflow). The prompt
 * names only the tmux session — connection details stay in the plugin — and
 * tells the agent to run commands in that session, not to open a second
 * connection, and to confirm destructive commands before executing them.
 */
export function buildTmuxChatPrompt(target: TmuxChatTarget): string {
  return [
    `Talk to the remote host through the existing local tmux session "${target.session}". Do NOT open a new SSH connection; drive the session with tmux:`,
    `- Read output:  tmux capture-pane -p -t ${shellQuote(target.session)} -S -60`,
    `- Send a command:  tmux send-keys -t ${shellQuote(target.session)} -l <command>`,
    `  then  tmux send-keys -t ${shellQuote(target.session)} Enter`,
    `  then poll capture-pane until the shell prompt returns, and report the output.`,
    ``,
    `If the ssh-remote-tmux skill is available, load it and follow its workflow instead. Confirm any destructive or state-changing command with me before running it in the session.`,
  ].join("\n");
}
