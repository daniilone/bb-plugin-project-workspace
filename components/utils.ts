// Frontend path/format helpers (mirror lib/paths.ts semantics: relative POSIX).
export function joinRel(base: string, name: string): string {
  return base === "" ? name : `${base}/${name}`;
}

export function parentRel(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function baseName(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? path : path.slice(index + 1);
}

/**
 * Absolute remote path for a root-relative path: `<root>/<rel>`. The root is
 * used exactly as configured (`~` is preserved, resolved on the server), so a
 * copied path matches what the mount's address bar shows.
 */
export function absoluteRemotePath(root: string, rel: string): string {
  const base = root.trim().replace(/\/+$/, "");
  if (rel === "") return base === "" ? "/" : base;
  if (base === "" || base === "/") return `/${rel}`;
  return `${base}/${rel}`;
}

export function segmentsRel(path: string): string[] {
  return path === "" ? [] : path.split("/");
}

/**
 * Normalize a manually typed browser path to a root-relative POSIX path.
 * Accepts the full remote path (`/srv/app/src`, `~/code/src`, the mount
 * root from the config) or a plain relative one (`src/app`, `./src//app/`)
 * and collapses it to `src/app`. `..` escapes and backslashes are refused
 * before any RPC call, matching the server's root confinement rule.
 */
export function parsePathInput(raw: string, root: string): string {
  const value = raw.trim();
  if (value.includes("\x00")) throw new Error("Path contains NUL bytes");
  if (value.includes("\\")) throw new Error("Use forward slashes in paths");
  const mountRoot = root.trim().replace(/\/+$/, "");
  let relative = value;
  // Strip a leading mount root or `~` so a path copied from the editor
  // toolbar, a shell, or the config still resolves inside the mount.
  for (const prefix of mountRoot === "~" ? ["~"] : [mountRoot, "~"]) {
    if (prefix !== "" && prefix !== "/" && (relative === prefix || relative.startsWith(`${prefix}/`))) {
      relative = relative.slice(prefix.length);
      break;
    }
  }
  const segments = relative.split("/").filter((segment) => segment !== "" && segment !== ".");
  for (const segment of segments) {
    if (segment === "..") throw new Error("Path escapes the mount root");
    if (segment.length > 255) throw new Error("Path segment too long");
  }
  return segments.join("/");
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size;
  let unit = "";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export function formatMtime(mtimeMs: number | null): string {
  if (mtimeMs === null) return "";
  const date = new Date(mtimeMs);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? { hour: "2-digit", minute: "2-digit" } : { year: "numeric" }),
  });
}

/**
 * `user@host:port` label for terminal tab titles. Port defaults to SSH's 22
 * so a tab always says which endpoint the shell belongs to.
 */
export function formatTerminalTarget(config: {
  user?: string | undefined;
  host: string;
  port?: number | undefined;
}): string {
  const user = config.user?.trim() ?? "";
  const port = config.port ?? 22;
  return `${user === "" ? "" : `${user}@`}${config.host}:${port}`;
}

/** Untrusted RPC/params payloads: narrow to what we accept. */
export function parseMountPath(
  params: unknown,
): { mount: string; path: string; tmuxSession?: string } | null {
  if (params === null || typeof params !== "object") return null;
  const candidate = params as Record<string, unknown>;
  if (
    typeof candidate.mount !== "string" ||
    typeof candidate.path !== "string" ||
    candidate.mount === "" ||
    candidate.path === ""
  ) {
    return null;
  }
  const tmuxSession = candidate.tmuxSession;
  return {
    mount: candidate.mount,
    path: candidate.path,
    ...(typeof tmuxSession === "string" && tmuxSession !== "" ? { tmuxSession } : {}),
  };
}

/** Extract a readable message from an unknown thrown error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}