// bb-plugin-project-workspace — shared RPC contract and config schemas.
//
// Schemas run at the wire boundary. Handler input/output are inferred from
// the shared contract; app.tsx imports only its type.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { treeSnapshotSchema } from "./lib/comparison-index-contract";
import { fileSearchOptionsSchema, fileSearchResultSchema } from "./lib/file-search-contract";

// -- SSH FS configs ----------------------------------------------------------
//
// Mirrors vscode-sshfs configs minus the VS Code shell: each config names an
// SSH target and the remote root directory it mounts. `host` is the host
// only — the SSH username lives in its own `user` field. Root-relative
// paths in every other call are resolved against `root` on the server.

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Mount names are free-form labels (any printable text, ≤ 100 chars). */
export const mountNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(100, "Name must be at most 100 characters")
  .refine((value) => !CONTROL_CHARS.test(value), "Name cannot contain control characters");

/** Sidebar group label used for configs saved before grouping existed. */
export const DEFAULT_GROUP = "Default";

/** Group names are free-form labels chosen by the user (≤ 100 chars). */
export const groupNameSchema = z
  .string()
  .trim()
  .min(1, "Group is required")
  .max(100, "Group must be at most 100 characters")
  .refine((value) => !CONTROL_CHARS.test(value), "Group cannot contain control characters");

/** Secret-setting keys mirror config names (no trimming on stored keys). */
const secretKeySchema = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => !CONTROL_CHARS.test(value));

const POSIX_PATH_PATTERN = /^[^\x00\n]*$/;

export const configSchema = z
  .object({
    name: mountNameSchema,
    /** Display name for renamed profiles. The original name identifies saved bindings and secrets. */
    label: mountNameSchema.optional(),
    protocol: z.enum(["ssh", "ftp"]).optional(),
    auth: z.enum(["password", "key", "agent"]).optional(),
    /** Sidebar group this connection belongs to; missing = DEFAULT_GROUP. */
    group: groupNameSchema.optional(),
    host: z
      .string()
      .min(1, "Host is required")
      .max(255)
      .refine((value) => !/\s/.test(value), "Host cannot contain spaces")
      .refine((value) => !value.includes("@"), "Put the username in the User field, not in Host"),
    user: z.string().trim().min(1).max(128).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    root: z
      .string()
      .max(1024)
      .regex(POSIX_PATH_PATTERN, "Root must be a POSIX path")
      .optional(),
    keyPath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .regex(POSIX_PATH_PATTERN, "keyPath must be a local file path")
      .optional(),
  })
  .strict();

export type SshFsConfig = z.infer<typeof configSchema>;

/** Secrets live server-side only (secret setting); never in configs. */
export const secretsSchema = z
  .record(
    secretKeySchema,
    z
      .object({
        password: z.string().max(512).optional(),
        passphrase: z.string().max(512).optional(),
      })
      .strict(),
  )
  .default({});

export type ConfigSecrets = z.infer<typeof secretsSchema>;

/**
 * Config as the frontend sees it: auth facts stripped, plus a boolean so the
 * UI can show "password saved" without ever seeing the value.
 */
export const configViewSchema = configSchema.extend({
  connected: z.boolean(),
  resolvedRoot: z.string().optional(),
  connectionState: z.enum(["disconnected", "connecting", "connected", "reconnecting"]).optional(),
  hasPassword: z.boolean(),
  hasPassphrase: z.boolean().optional(),
});

export type ConfigView = z.infer<typeof configViewSchema>;
/**
 * One config as it appears in an export file: `secrets` (password,
 * passphrase) may travel inside the file, so the exported JSON then contains
 * plaintext credentials. `connected`/`hasPassword` are never stored.
 */
export const importConfigEntrySchema = configSchema.extend({
  secrets: z
    .object({
      password: z.string().max(512).optional(),
      passphrase: z.string().max(512).optional(),
    })
    .strict()
    .optional(),
})
  .strict();

export type ImportConfigEntry = z.infer<typeof importConfigEntrySchema>;


/** Hard cap on configs per install (matches the stored `configs` array). */
export const MAX_CONFIGS = 64;

// -- Remote file system DTOs -------------------------------------------------

export const fsKindSchema = z.enum(["dir", "file", "link", "other"]);

export const fsEntrySchema = z.object({
  name: z.string().max(1024),
  kind: fsKindSchema,
  size: z.number().int().min(0),
  mtimeMs: z.number().int().min(0).nullable(),
  mode: z.number().int().min(0).nullable(),
});

export type FsEntry = z.infer<typeof fsEntrySchema>;

/** Maximum size of a file read over RPC/CLI (bytes). */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Maximum size of an equal-sized file pair checked automatically. */
export const MAX_COMPARE_BYTES = 64 * 1024 * 1024;

export const PROJECT_WORKSPACE_ROUTE = "/project-workspace";
export const localMappingPathSchema = z.string().max(4096)
  .trim()
  .transform((path) => path.replaceAll("\\", "/"))
  .refine((path) => !path.startsWith("/") && !/^[a-z]:/i.test(path) && !path.includes("\x00"),
    "Enter a relative path inside the local working folder.")
  .refine((path) => path.split("/").every((part) => part !== ".." && part.length <= 255),
    "The local path cannot leave the working folder or contain a folder name over 255 characters.")
  .transform((path) => path.split("/").filter((part) => part !== "" && part !== ".").join("/"));
export const folderMappingSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(160),
  remoteRoot: z.string().max(4096),
  localRoot: localMappingPathSchema.optional(),
  comparisonExcludes: z.array(localMappingPathSchema).max(128).optional(),
  comparisonIncludes: z.array(localMappingPathSchema).max(128).optional(),
});
const projectServerSchema = z.object({
  mount: mountNameSchema,
  activeMapping: z.string().max(120),
  mappings: z.array(folderMappingSchema).max(64),
});
export const projectFoldersSchema = projectServerSchema.extend({
  /** Settings for the other attached servers. Legacy records store only the active server. */
  otherServers: z.array(projectServerSchema).max(63).optional(),
}).refine(({ mount, otherServers = [] }) =>
  new Set([mount, ...otherServers.map((server) => server.mount)]).size === otherServers.length + 1,
  "Each project server must be unique");
export type FolderMapping = z.infer<typeof folderMappingSchema>;
export type ProjectFolders = z.infer<typeof projectFoldersSchema>;
/** Maximum characters of text written in one call. */
export const MAX_WRITE_CHARS = 2 * 1024 * 1024;
/** Columns of the CLI `ls` table. */
export const CLI_LIST_MAX_ENTRIES = 2000;

/** Realtime channel the frontend refetches on (connection/config changes). */
/** File events carry optional paths relative to the mount root; absence requests a rescan. */
export const LOCAL_FS_CHANGED = "project-workspace-local-fs-changed";
export const SSHF_CHANGED = "project-workspace-changed";

/** Realtime channel for SSH terminal output streaming. */
export const SSHF_TERMINAL_DATA = "project-workspace-terminal";

/**
 * Plugin HTTP route (GET) that streams a file or folder download. It lives in
 * the contract so the frontend can build the URL without importing the
 * Node-only download helpers.
 */
export const DOWNLOAD_ROUTE = "/download";

/**
 * Plugin HTTP route (POST) for staging chunks, committing a complete upload,
 * or discarding its staging file.
 */
export const UPLOAD_ROUTE = "/upload";

/** Raw bytes per upload request (before base64 encoding in the JSON body). */
export const UPLOAD_CHUNK_BYTES = 512 * 1024;

// -- tmux sessions -----------------------------------------------------------

/** tmux session names may not contain `.` or `:` (tmux target syntax) nor control characters. */
export const tmuxSessionNameSchema = z
  .string()
  .trim()
  .min(1, "tmux session name is required")
  .max(128, "tmux session name must be at most 128 characters")
  .refine((value) => !CONTROL_CHARS.test(value), "tmux session name cannot contain control characters")
  .refine((value) => !/[.:]/.test(value), "tmux session name cannot contain '.' or ':'");

/** One tmux session on a mount's host, as reported by `tmux list-sessions`. */
export const tmuxSessionSchema = z.object({
  name: tmuxSessionNameSchema,
  windows: z.number().int().min(0),
  attached: z.boolean(),
  createdAt: z.number().int().min(0).nullable(),
  /** True when the pane's foreground process is still `ssh` (connected to the mount's host). */
  ssh: z.boolean(),
  /**
   * Coarse pane health: `connected` (live ssh pane), `disconnected` (an ssh
   * pane exited under `remain-on-exit`, e.g. a network drop), `idle` (a live
   * local shell with no ssh), or `unknown` (pane listing unavailable).
   */
  health: z.enum(["connected", "disconnected", "idle", "unknown"]),
});

export type TmuxSession = z.infer<typeof tmuxSessionSchema>;

// -- RPC contract ------------------------------------------------------------

export const rpcContract = defineRpcContract({
  /** Full config list with live connection state. */
  configs_list: {
    input: z.null(),
    output: z.object({ configs: z.array(configViewSchema) }),
  },
  /** Replace the whole config list (add/rename/delete). */
  configs_save: {
    input: z.object({ configs: z.array(configSchema).max(MAX_CONFIGS) }),
    output: z.object({ configs: z.array(configViewSchema) }),
  },
  /** Import configs from an exported JSON file, upserting by name. */
  configs_import: {
    input: z.object({ configs: z.array(importConfigEntrySchema).max(MAX_CONFIGS) }),
    output: z.object({
      added: z.number().int().min(0),
      updated: z.number().int().min(0),
      configs: z.array(configViewSchema),
    }),
  },
  /** Export all configs together with their secrets as one JSON string. */
  configs_export: {
    input: z.null(),
    output: z.string(),
  },
  /** Set or clear (password: null) the saved password for one config. */
  secrets_set: {
    input: z.object({
      name: mountNameSchema,
      password: z.string().max(512).nullable().optional(),
      passphrase: z.string().max(512).nullable().optional(),
    }),
    output: z.object({ hasPassword: z.boolean() }),
  },
  /** Frontend session policy: how long a mount session is remembered and whether tmux is enabled. */
  settings_get: {
    input: z.null(),
    output: z.object({
      sessionRememberSeconds: z.number().int().min(0),
      enableTmux: z.boolean(),
      confirmDelete: z.boolean(),
    }),
  },
  mounts_connect: {
    input: z.object({ name: mountNameSchema }),
    output: z.object({
      connected: z.boolean(),
      root: z.string(),
      user: z.string(),
      host: z.string(),
      port: z.number().int().min(1).max(65535),
    }),
  },
  mounts_disconnect: {
    input: z.object({ name: mountNameSchema }),
    output: z.object({ disconnected: z.boolean() }),
  },
  /** Authenticate + open SFTP + resolve the root, then close again. */
  mounts_test: {
    input: z.object({
      name: mountNameSchema,
      /** Test unsaved form values instead of the saved config. */
      config: configSchema.optional(),
      /** Password for the ad-hoc config: null = none, omitted = saved secret. */
      password: z.string().max(512).nullable().optional(),
      passphrase: z.string().max(512).nullable().optional(),
    }),
    output: z.object({ ok: z.boolean(), latencyMs: z.number().int().min(0) }),
  },
  fs_search: { input: fileSearchOptionsSchema.extend({ mount: mountNameSchema }), output: fileSearchResultSchema },
  fs_index: { input: z.object({ mount: mountNameSchema, path: z.string().min(1).max(4096), excludes: z.array(z.string()).optional(), includes: z.array(z.string()).optional(), force: z.boolean().optional() }), output: treeSnapshotSchema },
  fs_list: {
    input: z.object({ mount: mountNameSchema, path: z.string().min(1).max(4096) }),
    output: z.object({
      path: z.string(),
      entries: z.array(fsEntrySchema),
      truncated: z.boolean(),
    }),
  },
  fs_read: {
    input: z.object({
      mount: mountNameSchema,
      path: z.string().min(1).max(4096),
      maxBytes: z.number().int().min(1).max(MAX_FILE_BYTES).optional(),
    }),
    output: z.object({
      path: z.string(),
      content: z.string(),
      size: z.number().int().min(0),
      mtimeMs: z.number().int().min(0).nullable(),
      isBinary: z.boolean(),
    }),
  },
  fs_write: {
    input: z.object({
      mount: mountNameSchema,
      path: z.string().min(1).max(4096),
      content: z.string().max(MAX_WRITE_CHARS),
    }),
    output: z.object({ size: z.number().int().min(0), mtimeMs: z.number().int().min(0).nullable() }),
  },
  fs_mkdir: {
    input: z.object({ mount: mountNameSchema, path: z.string().min(1).max(4096), recursive: z.boolean().optional() }),
    output: z.object({ created: z.boolean() }),
  },
  fs_delete: {
    input: z.object({ mount: mountNameSchema, path: z.string().min(1).max(4096) }),
    output: z.object({ removed: z.boolean() }),
  },
  fs_rename: {
    input: z.object({
      mount: mountNameSchema,
      from: z.string().min(1).max(4096),
      to: z.string().min(1).max(4096),
    }),
    output: z.object({ renamed: z.boolean() }),
  },
  /** Open a PTY shell on the mount; returns a session ID the frontend uses for
   * subsequent terminal_write/resize/close calls. Output streams via realtime.
   * When `tmuxSession` is given the pane runs `tmux new-session -A -s
   * <session>` locally (on the machine running bb) and executes `ssh` into
   * the mount's host inside that tmux pane. Tmux sessions are local, so
   * `tmux ls` / `tmux attach -t <session>` outside bb reach the same sessions.
   * `path` is validated but only used to select the mount's root when
   * `tmuxSession` is absent (plain remote PTY shell). */
  terminal_open: {
    input: z.object({
      mount: mountNameSchema,
      path: z.string().min(1).max(4096),
      cols: z.number().int().min(1),
      rows: z.number().int().min(1),
      tmuxSession: tmuxSessionNameSchema.optional(),
    }),
    output: z.object({ sessionId: z.string() }),
  },
  /** Send keystrokes (or pasted text) to an open shell session. */
  terminal_write: {
    input: z.object({ sessionId: z.string(), data: z.string() }),
    output: z.object({ written: z.boolean() }),
  },
  /** Resize the PTY of an open shell session. */
  terminal_resize: {
    input: z.object({
      sessionId: z.string(),
      cols: z.number().int().min(1),
      rows: z.number().int().min(1),
    }),
    output: z.object({ resized: z.boolean() }),
  },
  /** Close a shell session, releasing the SSH channel. */
  terminal_close: {
    input: z.object({ sessionId: z.string() }),
    output: z.object({ closed: z.boolean() }),
  },
  /** List tmux sessions running locally on the machine running bb. */
  tmux_list: {
    input: z.object({ name: mountNameSchema }),
    output: z.object({ sessions: z.array(tmuxSessionSchema) }),
  },
  /** Create a detached tmux session locally on the machine running bb. Omits
   * `session` to derive the name from the config's `host` field (`.` → `_`). */
  tmux_create: {
    input: z.object({
      name: mountNameSchema,
      session: tmuxSessionNameSchema.optional(),
    }),
    output: z.object({
      session: tmuxSessionNameSchema,
      created: z.boolean(),
    }),
  },
  /** Re-run the pane's `ssh` in an existing local tmux session whose ssh
   * connection dropped (network glitch): respawns the pane with the same
   * connection command, so the user reconnects without recreating the session. */
  tmux_reconnect: {
    input: z.object({
      name: mountNameSchema,
      session: tmuxSessionNameSchema,
    }),
    output: z.object({ reconnected: z.boolean() }),
  },
  /** Kill one tmux session running locally on the machine running bb. */
  tmux_delete: {
    input: z.object({
      name: mountNameSchema,
      session: tmuxSessionNameSchema,
    }),
    output: z.object({ deleted: z.boolean() }),
  },
});
