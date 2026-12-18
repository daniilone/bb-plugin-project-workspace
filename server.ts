// bb-plugin-project-workspace — mount remote directories over SSH and browse, open, and
// edit files over SFTP, mimicking vscode-sshfs. One connection per config
// (reused across UI and CLI), idle-closed; all file paths are relative to the
// config's root, traversal is refused.
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { Readable } from "node:stream";
import { z } from "zod";
import {
  CLI_LIST_MAX_ENTRIES,
  DOWNLOAD_ROUTE,
  MAX_FILE_BYTES,
  MAX_COMPARE_BYTES,
  PROJECT_WORKSPACE_ROUTE,
  projectFoldersSchema,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_ROUTE,
  configSchema,
  mountNameSchema,
  rpcContract,
  SSHF_CHANGED,
  SSHF_TERMINAL_DATA,
  type ConfigSecrets,
  type ConfigView,
  type SshFsConfig,
} from "./contract";
import {
  normalizeConfigs,
  parseSecrets,
  sshConnectConfig,
  validateConfigs,
} from "./lib/config";
import {
  encodeConnectionFile,
  mergeConfigLists,
  parseConnectionFile,
  stripConfigView,
  type ConnectionEntry,
} from "./lib/connection-file";
import { contentDisposition, createFolderZip, downloadName } from "./lib/download";
import { RemoteIndexCache, scanRemoteTree } from "./lib/remote-index";
import { isBinaryBuffer, resolveRemote } from "./lib/paths";
import { isTmuxMissing, isTmuxSessionGone, parseTmuxList, shellQuote, tmuxSessionNameForHost, TMUX_MISSING_MESSAGE } from "./lib/tmux";
import { connectProbeReady, createConnectProbe, removeConnectProbe, runTmux, type ConnectProbe } from "./lib/tmux-server";
import { ShellChannel, SftpManager, type MountInfo, type SftpSession } from "./lib/sftp";

import { registerWorkspaceGit } from "./lib/git-server";
import { registerProjectSections } from "./lib/project-sections-server";
import { orchestratorUsage, registerOrchestratorClient } from "./lib/orchestrator-client";
import { registerProjectAiUsage } from "./lib/project-ai-usage";

export { rpcContract } from "./contract";

const configsJsonSchema = z
  .string()
  .refine((value) => {
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  }, "Must be a valid JSON array of configs");

const secretsJsonSchema = z
  .string()
  .refine((value) => {
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  }, "Must be a valid JSON object: { name: { password?, passphrase? } }");

const downloadQuerySchema = z.object({
  mount: mountNameSchema,
  path: z.string().min(1).max(4096),
});

const uploadQuerySchema = z.object({
  mount: mountNameSchema,
  path: z.string().min(1).max(4096),
  offset: z.coerce.number().int().min(0).default(0),
  createOnly: z.literal("true").optional(),
  staging: z.uuid().optional(),
  final: z.literal("true").optional(),
  commit: z.literal("true").optional(),
  keepExisting: z.literal("true").optional(),
  discard: z.literal("true").optional(),
});

const MAX_UPLOAD_BASE64_CHARS = Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4 + 4;
const uploadBodySchema = z.object({
  data: z
    .string()
    .max(MAX_UPLOAD_BASE64_CHARS)
    .regex(
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      "Upload data must be base64",
    ),
});

function jsonResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function jsonValueResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** Wrap a Node stream in a Response, releasing the mount lease when it ends. */
function streamResponse(
  body: Readable,
  fileName: string,
  contentType: string,
  size: number | null,
  release: () => void,
  signal: AbortSignal,
): Response {
  let released = false;
  const cancel = () => body.destroy();
  const done = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", cancel);
    release();
  };
  body.once("end", done);
  body.once("close", done);
  body.once("error", done);
  const headers = new Headers({
    "content-type": contentType,
    "content-disposition": contentDisposition(fileName),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (size !== null) headers.set("content-length", String(size));
  const response = new Response(Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>, { headers });
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return response;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Build the local pane command that `ssh`es into a config's host, plus the
 * connect probe that signals a successful login. Shared by `tmux_create` and
 * `tmux_reconnect` so a reconnect uses exactly the same connection details.
 */
function buildTmuxSshCommand(
  config: SshFsConfig,
  secret: { password?: string; passphrase?: string },
): { sshCmd: string; probe: ConnectProbe } {
  const port = config.port ?? 22;
  const sshArgs = [
    "ssh",
    "-p", String(port),
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
    // Detect a dropped connection (network glitch) in ~45s instead of leaving
    // a frozen ssh process behind. Combined with `remain-on-exit=on`, the pane
    // survives the exit so `tmux_reconnect` can respawn it.
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "TCPKeepAlive=yes",
  ];
  // Mirror `sshConnectConfig`: an explicit key wins, a stored password means
  // password auth only (no agent keys to fail against first), and otherwise
  // the local ssh config/agent decides.
  if (config.keyPath) {
    sshArgs.push("-i", config.keyPath, "-o", "IdentitiesOnly=yes");
  } else if (secret.password) {
    sshArgs.push(
      "-o", "PubkeyAuthentication=no",
      "-o", "PreferredAuthentications=password,keyboard-interactive",
      // One prompt: with the secret wrong, ssh exits and the session dies
      // instead of re-running the askpass script in a loop forever.
      "-o", "NumberOfPasswordPrompts=1",
    );
  }
  sshArgs.push(config.user ? `${config.user}@${config.host}` : config.host);
  // The pane's `ssh` has no terminal to answer a prompt until someone
  // attaches, so feed the stored password/passphrase through SSH_ASKPASS,
  // and have `ssh` touch a local marker file after authentication
  // (LocalCommand runs on the client) — that marker is the success signal,
  // because the pane's command stays `ssh` even after the remote shell starts.
  const probeSecret = config.keyPath ? secret.passphrase : secret.password;
  const probe = createConnectProbe(probeSecret);
  const probeEnv =
    probe.askpass === undefined
      ? ""
      : `SSH_ASKPASS=${shellQuote(probe.askpass)} SSH_ASKPASS_REQUIRE=force `;
  sshArgs.push("-o", "PermitLocalCommand=yes", "-o", `LocalCommand=touch ${shellQuote(probe.marker)}`);
  const sshCmd = `${probeEnv}${sshArgs.map((argument) => shellQuote(argument)).join(" ")}`;
  return { sshCmd, probe };
}

/** Outcome of waiting for a tmux pane's ssh handshake. */
type TmuxConnectOutcome = "connected" | "dead" | "timeout";

/**
 * Wait for the pane's `ssh` to authenticate (marker), die (dead pane or a
 * vanished session), or outlast the deadline while still alive (a password
 * prompt the user can still answer after attaching).
 */
async function waitForTmuxConnect(session: string, probe: ConnectProbe): Promise<TmuxConnectOutcome> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await sleep(250);
    if (connectProbeReady(probe)) return "connected";
    const pane = await runTmux(["list-panes", "-t", session, "-F", "#{pane_dead}"]);
    if (pane.code !== 0 || pane.stdout.trim() === "1") return "dead";
  }
  return "timeout";
}

/** Last meaningful pane lines, for a connection-failure message. */
async function capturePaneTail(session: string): Promise<string> {
  const captured = await runTmux(["capture-pane", "-p", "-t", session, "-S", "-40"]);
  const lines = captured.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("**") && !/^Warning: /.test(line));
  return lines.length === 0 ? "" : ` Last output: ${lines.slice(-3).join(" / ")}.`;
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const indexCache = new RemoteIndexCache();
  function fileChanged(name: string, paths: string[]) { indexCache.invalidate(name, paths); bb.realtime.publish(SSHF_CHANGED, { kind: "file", name, paths }); }
  registerWorkspaceGit(bb);
  registerProjectSections(bb);
  registerOrchestratorClient(bb);
  registerProjectAiUsage(bb, orchestratorUsage(bb));
  const settings = bb.settings.define({
    configs: {
      type: "string",
      label: "SSH connection configs (JSON array)",
      description:
        '[{"name":"prod","host":"10.0.0.5","user":"deploy","root":"/srv/app",' +
        '"port":22,"keyPath":"/home/me/.ssh/id_ed25519"}]. ' +
        "Host is the host only — the SSH user has its own field. Root is the " +
        "mounted directory (`/`, `~/path`, or any absolute POSIX path).",
      experimental_multiline: true,
      experimental_schema: configsJsonSchema,
      default: "[]",
    },
    secrets: {
      type: "string",
      label: "Secrets (JSON, server-only)",
      description:
        'JSON object keyed by config name: {"prod":{"password":"…",' +
        '"passphrase":"…"}}. Set with `bb plugin config project-workspace set secrets \'{"prod":{"password":"…"}}\'` ' +
        "or from the SSH connection config dialog.",
      secret: true,
      experimental_schema: secretsJsonSchema,
    },
    idleTimeoutSeconds: {
      type: "number",
      label: "Close idle connections after (seconds, 0 = keep open)",
      description:
        "Each mount's SSH connection closes after this long without " +
        "operations; the next browse or edit reconnects automatically.",
      experimental_schema: z.number().int().min(0).max(3600),
      default: 0,
    },
    sessionRememberSeconds: {
      type: "number",
      label: "Remember mount sessions (seconds, 0 = off)",
      description:
        "The SSH connections page remembers where each mount was and auto-reconnects " +
        "mounts that were connected recently (idle-closed) when you return, " +
        "restoring the last directory. Once a disconnected mount's window " +
        "has elapsed its remembered directory is forgotten, so the next " +
        "connect lands on the mount root. Manual disconnects always end the " +
        "session. 0 disables auto-reconnect.",
      experimental_schema: z.number().int().min(0).max(86400),
      default: 600,
    },
    enableTmux: {
      type: "boolean",
      label: "Enable tmux sessions",
      description:
        "Show and manage local tmux sessions for connected SSH mounts in the sidebar.",
      default: false,
    },
    confirmDelete: {
      type: "boolean",
      label: "Confirm before deleting files and folders",
      description:
        "Show a confirmation dialog before deleting remote files and folders.",
      default: true,
    },
  });

  const manager = new SftpManager({
    idleTimeoutMs: 0, // replaced once settings load below
    log: (line) => bb.log.debug(line),
    resolveConnect: async (name) => {
      const { configs, secrets } = await loadState();
      const config = configs.find((candidate) => candidate.name === name);
      return config ? { config, connectOptions: sshConnectConfig(config, secrets) } : null;
    },
    onStateChange: (name, state, reason) => publishState(name, state === "connected", reason),
  });

  /** Locally running tmux terminals, keyed by session ID (one client per tab). */
  const localTerminals = new Map<string, { proc: ChildProcess; tmuxSession: string }>();

  /** Fresh configs + secrets + idle timeout from settings, normalized. */
  async function loadState(): Promise<{
    configs: SshFsConfig[];
    secrets: ConfigSecrets;
    idleTimeoutMs: number;
  }> {
    const values = await settings.get();
    let configs: SshFsConfig[] = [];
    try {
      configs = validateConfigs(JSON.parse(values.configs));
    } catch (error) {
      bb.log.error(`Invalid configs setting: ${error instanceof Error ? error.message : String(error)}`);
    }
    let secrets: ConfigSecrets = {};
    try {
      secrets = parseSecrets(values.secrets);
    } catch (error) {
      bb.log.error(`Invalid secrets setting: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      configs,
      secrets,
      idleTimeoutMs: (values.idleTimeoutSeconds ?? 0) * 1000,
    };
  }

  manager.setIdleTimeoutMs((await loadState()).idleTimeoutMs);
  settings.onChange(async () => {
    indexCache.clear();
    const state = await loadState();
    manager.setIdleTimeoutMs(state.idleTimeoutMs);
    for (const name of manager.trackedNames()) {
      const config = state.configs.find((candidate) => candidate.name === name);
      try { manager.reconcile(name, config ?? null, config ? sshConnectConfig(config, state.secrets) : undefined); }
      catch { await manager.disconnect(name); }
    }
    bb.realtime.publish(SSHF_CHANGED, { kind: "configs" });
    void bb.log.info(`settings changed (${state.configs.length} configs)`);
  });

  for (const method of ["GET", "POST"] as const) {
    bb.http.route(method, PROJECT_WORKSPACE_ROUTE, async (request) => {
      const projectId = new URL(request.req.url).searchParams.get("project");
      if (projectId === null || !/^proj_[a-zA-Z0-9_-]{1,100}$/.test(projectId)) {
        return jsonResponse(400, "A BB project is required");
      }
      try {
        await bb.sdk.projects.get({ projectId });
      } catch {
        return jsonResponse(404, "Project not available");
      }
      const key = `project-workspace:${projectId}`;
      if (method === "GET") {
        return jsonValueResponse(200, { workspace: (await bb.storage.kv.get(key)) ?? null });
      }
      const parsed = projectFoldersSchema.safeParse(await request.req.json().catch(() => null));
      if (!parsed.success) return jsonResponse(400, "Invalid project workspace settings");
      const workspace = parsed.data;
      const config = (await loadState()).configs.find((candidate) => candidate.name === workspace.mount);
      if (config === undefined) return jsonResponse(400, "Choose an existing SSH connection");
      try {
        for (const mapping of workspace.mappings) resolveRemote("/", mapping.remoteRoot || ".");
      } catch {
        return jsonResponse(400, "Server folder must be inside the connection root");
      }
      await bb.storage.kv.set(key, workspace);
      return jsonValueResponse(200, { workspace });
    });
  }

  // -- Downloads (streamed over SFTP) ---------------------------------------
  //
  // A browser download cannot use RPC: the response is a file, not JSON. This
  // route streams a file as-is or a folder as a ZIP, holding the mount lease
  // until the body finishes so the idle timer cannot close it mid-transfer.
  const zipProgress = new Map<string, string>();
  bb.http.route("GET", DOWNLOAD_ROUTE, async (request) => {
    const params = new URL(request.req.url).searchParams;
    const parsed = downloadQuerySchema.safeParse({
      mount: params.get("mount") ?? "",
      path: params.get("path") ?? "",
    });
    if (!parsed.success) {
      return jsonResponse(400, "Download requires a valid mount and path");
    }
    const { mount: name, path } = parsed.data;
    const transferId = params.get("transfer");
    const transferKey = transferId && z.uuid().safeParse(transferId).success
      ? JSON.stringify([name, path, transferId]) : undefined;
    if (params.get("progress") === "true") {
      return jsonValueResponse(200, { file: transferKey ? zipProgress.get(transferKey) ?? null : null });
    }
    const { configs, secrets } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) {
      return jsonResponse(404, `No SSH connection config named "${name}".`);
    }
    let lease: Awaited<ReturnType<typeof manager.lease>>;
    try {
      lease = await manager.lease(name, config, sshConnectConfig(config, secrets));
    } catch (error) {
      return jsonResponse(
        502,
        `Connection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const abs = resolveRemote(lease.root, path);
      const stat = await lease.session.stat(abs);
      if (params.get("fingerprint") === "true") {
        try {
          if (stat.kind !== "file" || stat.size > MAX_COMPARE_BYTES) {
            return jsonResponse(400, "File cannot be compared automatically");
          }
          const hash = createHash("sha256");
          const stream = lease.session.createReadStream(abs);
          const signal = request.req.raw.signal;
          const cancel = () => stream.destroy(new Error("Comparison canceled"));
          const closed = once(stream, "close");
          signal.addEventListener("abort", cancel, { once: true });
          let bytes = 0;
          try {
            await Promise.all([closed, (async () => {
              if (signal.aborted) cancel();
              for await (const chunk of stream) {
                bytes += chunk.length;
                if (bytes > MAX_COMPARE_BYTES) throw new Error("File grew during comparison");
                hash.update(chunk);
              }
            })()]);
          } finally {
            signal.removeEventListener("abort", cancel);
          }
          return jsonValueResponse(200, { digest: hash.digest("hex"), size: bytes });
        } finally {
          lease.release();
        }
      }
      if (stat.kind === "dir") {
        const body = createFolderZip(lease.session, abs, (file) => {
          if (transferKey) zipProgress.set(transferKey, file);
        });
        return streamResponse(
          body,
          downloadName(name, path, "dir"),
          "application/zip",
          null,
          () => {
            if (transferKey) zipProgress.delete(transferKey);
            lease.release();
          },
          request.req.raw.signal,
        );
      }
      if (stat.kind !== "file" && stat.kind !== "link") {
        throw new Error(`Cannot download ${path}: not a regular file`);
      }
      const body = lease.session.createReadStream(abs);
      return streamResponse(
        body,
        downloadName(name, path, stat.kind),
        "application/octet-stream",
        // A symlink's lstat size is its target path, not the file it points
        // at, so let the response use chunked encoding for links.
        stat.kind === "file" ? stat.size : null,
        lease.release,
        request.req.raw.signal,
      );
    } catch (error) {
      lease.release();
      return jsonResponse(400, error instanceof Error ? error.message : String(error));
    }
  });

  // -- Uploads (chunked over SFTP) ------------------------------------------
  //
  // RPC carries JSON only and multipart would trip the local-route content
  // type guard, so the frontend posts one base64 chunk at a time as JSON.
  // Managed transfers send chunks to a staging file in the destination's
  // directory and publish it only after the complete size has been verified.
  bb.http.route("POST", UPLOAD_ROUTE, async (request) => {
    const params = new URL(request.req.url).searchParams;
    const parsed = uploadQuerySchema.safeParse({
      mount: params.get("mount") ?? "",
      path: params.get("path") ?? "",
      offset: params.get("offset") ?? undefined,
      createOnly: params.get("createOnly") ?? undefined,
      staging: params.get("staging") ?? undefined,
      final: params.get("final") ?? undefined,
      commit: params.get("commit") ?? undefined,
      keepExisting: params.get("keepExisting") ?? undefined,
      discard: params.get("discard") ?? undefined,
    });
    if (!parsed.success) {
      return jsonResponse(400, "Upload requires a valid mount and path");
    }
    const { mount: name, path, offset, createOnly, staging, final, keepExisting, discard, commit } = parsed.data;
    if (staging === undefined && (final || keepExisting || discard || commit)) {
      return jsonResponse(400, "A staged upload ID is required");
    }
    const { configs, secrets } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) {
      return jsonResponse(404, `No SSH connection config named "${name}".`);
    }
    let lease: Awaited<ReturnType<typeof manager.lease>>;
    try {
      lease = await manager.lease(name, config, sshConnectConfig(config, secrets));
    } catch (error) {
      return jsonResponse(
        502,
        `Connection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const abs = resolveRemote(lease.root, path);
      const slash = path.lastIndexOf("/");
      const parentAbs =
        slash < 0 ? lease.root : resolveRemote(lease.root, path.slice(0, slash));
      const stagedPath = staging === undefined ? undefined : resolveRemote(
        lease.root,
        `${slash < 0 ? "" : path.slice(0, slash + 1)}.sshfs-upload-${staging}`,
      );
      if (discard && stagedPath !== undefined) {
        try {
          const info = await lease.session.stat(stagedPath);
          if (info.kind !== "file") return jsonResponse(400, "Invalid staged upload");
          await lease.session.delete(stagedPath);
        } catch (cause) {
          if (!(cause instanceof Error && cause.message.endsWith(": not found"))) throw cause;
        }
        return jsonValueResponse(200, { discarded: true });
      }
      await ensureRemoteDir(lease.session, parentAbs);

      let payload: unknown;
      try {
        payload = await request.req.json();
      } catch {
        return jsonResponse(400, "Upload body must be JSON");
      }
      const body = uploadBodySchema.safeParse(payload);
      if (!body.success) {
        return jsonResponse(400, "Upload body must contain base64 data");
      }
      const chunk = Buffer.from(body.data.data, "base64");
      if (chunk.byteLength > UPLOAD_CHUNK_BYTES) {
        return jsonResponse(
          413,
          `Upload chunk too large (max ${UPLOAD_CHUNK_BYTES} bytes)`,
        );
      }
      if (stagedPath !== undefined) {
        if (commit && chunk.byteLength !== 0) return jsonResponse(400, "Commit must not contain upload data");
        const current = commit || offset > 0 ? await lease.session.stat(stagedPath) : undefined;
        if (current && (current.kind !== "file" || current.size !== offset)) {
          return jsonResponse(409, "Staged upload has a different offset");
        }
        const written = commit && current ? current
          : await lease.session.writeChunk(stagedPath, chunk, offset, offset === 0, offset === 0, 0o600);
        if (final || commit) {
          let existing;
          try {
            existing = await lease.session.stat(abs);
          } catch (cause) {
            if (!(cause instanceof Error && cause.message.endsWith(": not found"))) throw cause;
          }
          if (existing && keepExisting) return jsonResponse(409, `File already exists: ${path}`);
          if (existing && existing.kind !== "file") return jsonResponse(409, "The server destination is not a regular file");
          await lease.session.setPermissions?.(stagedPath, (existing?.mode ?? 0o644) & 0o777);
          await lease.session.rename(stagedPath, abs, !keepExisting && existing !== undefined);
          fileChanged(name, [path]);
        }
        return jsonValueResponse(200, { size: written.size, mtimeMs: written.mtimeMs });
      }
      const written = createOnly === "true" && offset === 0
        ? await lease.session.writeChunk(abs, chunk, offset, true, true)
        : await lease.session.writeChunk(abs, chunk, offset, offset === 0);
      fileChanged(name, [path]);
      return jsonValueResponse(200, { size: written.size, mtimeMs: written.mtimeMs });
    } catch (error) {
      return jsonResponse(400, error instanceof Error ? error.message : String(error));
    } finally {
      lease.release();
    }
  });

  function configView(config: SshFsConfig, secrets: ConfigSecrets): ConfigView {
    const resolvedRoot = manager.resolvedRoot(config.name);
    return {
      ...config,
      connected: manager.isConnected(config.name),
      ...(resolvedRoot && resolvedRoot !== config.root ? { resolvedRoot } : {}),
      connectionState: manager.connectionState(config.name),
      hasPassword: secrets[config.name]?.password !== undefined,
    };
  }

  /** Resolve a config + secrets and open/reuse its SSH connection. */
  async function connectMount(name: string): Promise<MountInfo> {
    const { configs, secrets } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
    return manager.connect(name, config, sshConnectConfig(config, secrets));
  }

  /** Open (or reuse) the mount's connection, then close it unless it was already open. */
  async function testConnection(name: string): Promise<number> {
    const { configs, secrets } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
    const started = Date.now();
    const probeName = `__config_test_${randomUUID()}`;
    try {
      await manager.connect(probeName, config, sshConnectConfig(config, secrets), { autoReconnect: false });
      return Date.now() - started;
    } finally {
      await manager.disconnect(probeName);
    }
  }

  /** Run one file operation against a mount by config name. */
  async function withMount<T>(
    name: string,
    fn: (session: SftpSession, root: string) => Promise<T>,
    options?: { retry?: "read" },
  ): Promise<T> {
    const { configs, secrets } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
    return manager.withSession(name, config, sshConnectConfig(config, secrets), fn, options);
  }

  /**
   * Validate root-relative paths BEFORE any connection is attempted, so
   * traversal or malformed input fails fast instead of opening a session.
   */
  async function guardPaths(name: string, rels: string[]): Promise<void> {
    const { configs } = await loadState();
    const config = configs.find((candidate) => candidate.name === name);
    if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
    for (const rel of rels) resolveRemote(config.root ?? "/", rel);
  }

  /**
   * Create a remote directory (and any missing parents) for uploads. Existing
   * segments are left alone; a missing one is created and a real failure
   * (permission, not a directory) propagates with the SFTP error.
   */
  async function ensureRemoteDir(session: SftpSession, absDir: string): Promise<void> {
    if (absDir === "" || absDir === "/") return;
    try {
      await session.stat(absDir);
      return;
    } catch (cause) {
      if (!(cause instanceof Error && cause.message.endsWith(": not found"))) throw cause;
    }
    const parts = absDir.split("/").filter((part) => part !== "");
    let current = "";
    for (const part of parts) {
      current = `${current}/${part}`;
      try {
        await session.stat(current);
      } catch {
        await session.mkdir(current);
      }
    }
  }
/** Open a terminal tab attached to an existing local tmux session. The pane already runs `ssh` to the mount's host (started when the session was created via `tmux_create`). Throws if the session does not exist. `attach-session` (not `new-session -A`) is deliberate: if the session vanished between the check and the spawn, a missing target errors instead of silently creating a bare shell with no `ssh`. */
async function openLocalTmuxTerminal(tmuxSession: string): Promise<{ sessionId: string }> {
  const exists = await runTmux(["has-session", "-t", tmuxSession]);
  if (exists.code !== 0) {
    throw new Error(`tmux session "${tmuxSession}" does not exist. It may have been closed manually — refresh the mounts panel or create it again.`);
  }
  const sessionId = randomUUID();
  const proc = spawn("script", ["-qfc", `tmux attach-session -t ${shellQuote(tmuxSession)}`, "/dev/null"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, TERM: "screen-256color" },
  });
  localTerminals.set(sessionId, { proc, tmuxSession });
  const forward = (chunk: Buffer | string) =>
    void bb.realtime.publish(SSHF_TERMINAL_DATA, { sessionId, data: String(chunk) });
  proc.stdout?.on("data", forward);
  proc.stderr?.on("data", forward);
  proc.on("close", () => {
    localTerminals.delete(sessionId);
    void bb.realtime.publish(SSHF_TERMINAL_DATA, { sessionId, closed: true });
  });
  proc.on("error", (cause) => {
    bb.log.error(`tmux terminal "${sessionId}" failed: ${String(cause ?? cause)}`);
  });
  return { sessionId };
}

  function publishState(
    name: string,
    connected: boolean,
    reason?: string,
  ): void {
    bb.realtime.publish(SSHF_CHANGED, {
      kind: "state",
      name,
      connected,
      connectionState: manager.connectionState(name),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /** Convert any thrown error into an Error with a readable message. */
  function cliError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  function formatMtime(mtimeMs: number): string {
    return new Date(mtimeMs).toISOString().slice(0, 16).replace("T", " ");
  }

  /** Validate + merge an imported list into the stored configs, upserting by
   * name (same name replaces, new names append). Persists both the `configs`
   * and `secrets` settings and returns counts.
   */
  async function applyConfigs(incoming: ConnectionEntry[]): Promise<{
    added: number;
    updated: number;
    configs: ConfigView[];
  }> {
    const state = await loadState();
    const nextSecrets: ConfigSecrets = { ...state.secrets };
    const clean: SshFsConfig[] = [];
    for (const entry of incoming) {
      clean.push(stripConfigView(entry));
      const secret = entry.secrets;
      if (secret !== undefined) {
        const before = nextSecrets[entry.name] ?? {};
        nextSecrets[entry.name] = {
          ...before,
          ...(secret.password !== undefined ? { password: secret.password } : {}),
          ...(secret.passphrase !== undefined ? { passphrase: secret.passphrase } : {}),
        };
        if (nextSecrets[entry.name].password === undefined && nextSecrets[entry.name].passphrase === undefined) {
          delete nextSecrets[entry.name];
        }
      }
    }
    const validated = validateConfigs(clean);
    const merged = mergeConfigLists(state.configs, validated);
    await settings.experimental_set({ configs: JSON.stringify(normalizeConfigs(merged.configs)) });
    await settings.experimental_set({ secrets: JSON.stringify(nextSecrets) });
    const after = await loadState();
    return {
      added: merged.added,
      updated: merged.updated,
      configs: after.configs.map((config) => configView(config, after.secrets)),
    };
  }

  // -- RPC (frontend data plane) --------------------------------------------
  bb.rpc.register(rpcContract, {
    configs_list: async () => {
      const { configs, secrets } = await loadState();
      return { configs: configs.map((config) => configView(config, secrets)) };
    },
    configs_save: async ({ configs }) => {
      const normalized = normalizeConfigs(validateConfigs(configs));
      await settings.experimental_set({ configs: JSON.stringify(normalized) });
      const state = await loadState();
      return { configs: state.configs.map((config) => configView(config, state.secrets)) };
    },
    configs_import: async ({ configs }) => applyConfigs(configs),
    configs_export: async () => {
      const { configs, secrets } = await loadState();
      return encodeConnectionFile(configs, secrets);
    },
    secrets_set: async ({ name, password }) => {
      const state = await loadState();
      if (!state.configs.some((config) => config.name === name)) {
        throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
      }
      const entry = state.secrets[name] ?? {};
      if (password === null) delete entry.password;
      else entry.password = password;
      const next: ConfigSecrets = { ...state.secrets };
      if (entry.passphrase === undefined && entry.password === undefined) delete next[name];
      else next[name] = entry;
      await settings.experimental_set({ secrets: JSON.stringify(next) });
      return { hasPassword: entry.password !== undefined };
    },
    settings_get: async () => {
      const values = await settings.get();
      return {
        sessionRememberSeconds: values.sessionRememberSeconds ?? 600,
        enableTmux: values.enableTmux ?? false,
        confirmDelete: values.confirmDelete !== false,
      };
    },
    mounts_connect: async ({ name }) => {
      const info = await connectMount(name);
      publishState(name, true);
      return { connected: true, root: info.root, user: info.user, host: info.host, port: info.port };
    },
    mounts_disconnect: async ({ name }) => {
      const disconnected = await manager.disconnect(name);
      publishState(name, false);
      return { disconnected };
    },
    mounts_test: async ({ name, config, password }) => {
      // The config dialog can test unsaved values before they are stored.
      // Use a synthetic mount name so a real connection is never reused or
      // disturbed, and always close the probe connection afterwards.
      if (config === undefined) {
        return { ok: true, latencyMs: await testConnection(name) };
      }
      const parsed = configSchema.parse(config);
      let secrets: ConfigSecrets = {};
      if (password !== null && password !== undefined) {
        secrets = { [parsed.name]: { password } };
      } else if (password === undefined) {
        const state = await loadState();
        const saved = state.secrets[parsed.name];
        if (saved !== undefined) secrets = { [parsed.name]: saved };
      }
      const probeName = `__config_test_${randomUUID()}`;
      const started = Date.now();
      try {
        await manager.connect(probeName, parsed, sshConnectConfig(parsed, secrets), { autoReconnect: false });
        return { ok: true, latencyMs: Date.now() - started };
      } finally {
        await manager.disconnect(probeName);
      }
    },
    fs_index: async ({ mount, path, excludes, includes, force }, { experimental_signal: signal }) => {
      await guardPaths(mount, [path]);
      return indexCache.get(mount, path, { excludes, includes, force, signal }, () => withMount(mount, async (session, root) => {
        const snapshot = await scanRemoteTree(session, resolveRemote(root, path), { excludes, includes, signal });
        return { ...snapshot, root: path };
      }, { retry: "read" }));
    },
    fs_list: async ({ mount, path }) => {
      await guardPaths(mount, [path]);
      return withMount(mount, async (session, root) => {
        const entries = await session.listDir(resolveRemote(root, path));
        return {
          path,
          entries: entries.slice(0, CLI_LIST_MAX_ENTRIES),
          truncated: entries.length > CLI_LIST_MAX_ENTRIES,
        };
      }, { retry: "read" });
    },
    fs_read: async ({ mount, path, maxBytes = MAX_FILE_BYTES }) => {
      await guardPaths(mount, [path]);
      return withMount(mount, async (session, root) => {
        const abs = resolveRemote(root, path);
        const { buffer, mtimeMs } = await session.readFile(abs, maxBytes);
        const isBinary = isBinaryBuffer(buffer);
        return {
          path,
          content: isBinary ? "" : buffer.toString("utf8"),
          size: buffer.length,
          mtimeMs,
          isBinary,
        };
      }, { retry: "read" });
    },
    fs_mkdir: async ({ mount, path, recursive }) => {
      await guardPaths(mount, [path]);
      await withMount(mount, async (session, root) => {
        const absolute = resolveRemote(root, path);
        if (recursive) {
          await ensureRemoteDir(session, absolute);
          if ((await session.stat(absolute)).kind !== "dir") throw new Error("The server destination is not a folder.");
        } else await session.mkdir(absolute);
      });
      fileChanged(mount, [path]);
      return { created: true };
    },
    fs_delete: async ({ mount, path }) => {
      await guardPaths(mount, [path]);
      await withMount(mount, (session, root) => session.delete(resolveRemote(root, path)));
      fileChanged(mount, [path]);
      return { removed: true };
    },
    fs_rename: async ({ mount, from, to }) => {
      await guardPaths(mount, [from, to]);
      await withMount(mount, (session, root) => session.rename(resolveRemote(root, from), resolveRemote(root, to)));
      fileChanged(mount, [from, to]);
      return { renamed: true };
    },
    fs_write: async ({ mount, path, content }) => {
      await guardPaths(mount, [path]);
      const result = await withMount(mount, async (session, root) => {
        const abs = resolveRemote(root, path);
        const buffer = Buffer.from(content, "utf8");
        if (buffer.byteLength > MAX_FILE_BYTES) {
          throw new Error(`File too large: ${buffer.byteLength} bytes (max ${MAX_FILE_BYTES})`);
        }
        return session.writeFile(abs, buffer);
      });
      fileChanged(mount, [path]);
      return result;
    },
    terminal_open: async ({ mount: name, path, cols, rows, tmuxSession }) => {
      await guardPaths(name, [path]);
      const { configs, secrets } = await loadState();
      const config = configs.find((candidate) => candidate.name === name);
      if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
      // Local tmux (machine running bb): the tmux session lives here, not on
      // the SSH host. The pane already runs `ssh` to the mount's host (started
      // when the session was created via `tmux_create`). Just attach to it.
      if (tmuxSession !== undefined) return await openLocalTmuxTerminal(tmuxSession);
      // Plain remote PTY shell over the mount's SSH connection.
      const connectOptions = sshConnectConfig(config, secrets);
      const { root } = await manager.connect(name, config, connectOptions);
      const absPath = resolveRemote(root, path);
      const { channel } = await manager.openShell(name, config, connectOptions, cols, rows);
      channel.write(`cd '${shellQuote(absPath)}'\n`);
      channel.onData((data) => {
        bb.realtime.publish(SSHF_TERMINAL_DATA, { sessionId: channel.id, data });
      });
      channel.onClose(() => {
        bb.realtime.publish(SSHF_TERMINAL_DATA, { sessionId: channel.id, closed: true });
      });
      return { sessionId: channel.id };
    },
    terminal_write: async ({ sessionId, data }) => {
      const entry = localTerminals.get(sessionId);
      if (entry !== undefined && entry.proc.stdin !== null) {
        entry.proc.stdin.write(data);
        return { written: true };
      }
      manager.shellWrite(sessionId, data);
      return { written: true };
    },
    terminal_resize: async ({ sessionId, cols, rows }) => {
      const entry = localTerminals.get(sessionId);
      if (entry !== undefined) {
        // Ask tmux to force the local window to the requested size. Tmux keeps
        // the session alive after the tab closes, so resizing here matches the
        // xterm.js `fit()` the frontend runs on open.
        void runTmux(["resize-window", "-t", entry.tmuxSession, "-x", String(cols), "-y", String(rows)]);
        return { resized: true };
      }
      manager.shellResize(sessionId, cols, rows);
      return { resized: true };
    },
    terminal_close: async ({ sessionId }) => {
      const entry = localTerminals.get(sessionId);
      if (entry !== undefined) {
        entry.proc.kill();
        return { closed: true };
      }
      const closed = manager.shellClose(sessionId);
      return { closed };
    },
    tmux_list: async ({ name }) => {
      const values = await settings.get();
      if (!values.enableTmux) return { sessions: [] };
      const [result, panes] = await Promise.all([
        runTmux(["list-sessions", "-F", "#{session_name}:#{session_windows}:#{session_attached}:#{session_created}"]),
        runTmux(["list-panes", "-a", "-F", "#{session_name}:#{pane_current_command}:#{pane_dead}"]),
      ]);
      return { sessions: parseTmuxList(result, panes) };
    },
    tmux_create: async ({ name, session: requested }) => {
      const values = await settings.get();
      if (!values.enableTmux) {
        throw new Error("tmux sessions are disabled in Project Workspace settings");
      }
      const { configs, secrets } = await loadState();
      const config = configs.find((candidate) => candidate.name === name);
      if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
      const session = requested ?? tmuxSessionNameForHost(config.host);
      const port = config.port ?? 22;
      const secret = secrets[config.name] ?? {};
      const { sshCmd, probe } = buildTmuxSshCommand(config, secret);
      try {
        // Create a detached local tmux session, then respawn its pane with the
        // `ssh` command. The window is created without a command first so
        // `remain-on-exit` can be set BEFORE ssh starts (a fast auth failure
        // would otherwise destroy the pane — and its output — before the
        // option lands). `remain-on-exit` stays on afterwards: when ssh exits
        // (a dropped connection), the pane and session survive as a dead pane
        // that `tmux_reconnect` can respawn.
        const create = await runTmux(["new-session", "-d", "-s", session]);
        if (create.code !== 0) {
          if (isTmuxMissing(create)) throw new Error(TMUX_MISSING_MESSAGE);
          if (/duplicate session/.test(create.stderr ?? "")) {
            throw new Error(`tmux session "${session}" already exists`);
          }
          throw new Error(
            `tmux new-session failed (exit ${create.code}): ${create.stderr?.trim() ?? ""}`,
          );
        }
        await runTmux(["set-option", "-w", "-t", session, "remain-on-exit", "on"]);
        const respawn = await runTmux(["respawn-pane", "-k", "-t", session, sshCmd]);
        if (respawn.code !== 0) {
          await runTmux(["kill-session", "-t", session]);
          throw new Error(
            `tmux respawn-pane failed (exit ${respawn.code}): ${respawn.stderr?.trim() ?? ""}`,
          );
        }
        const outcome = await waitForTmuxConnect(session, probe);
        if (outcome === "dead") {
          // Let ssh's final stderr ("Permission denied", ...) reach the pane
          // before capturing it.
          await sleep(200);
          const detail = await capturePaneTail(session);
          // Best-effort rollback; the session may already be gone.
          await runTmux(["kill-session", "-t", session]);
          throw new Error(
            `Could not establish SSH connection to tmux session "${session}" (` +
            `${config.user ? config.user + "@" : ""}${config.host}:${port}).${detail} ` +
            "Check the mount's host, user, port, and key." +
            (secret.password === undefined && secret.passphrase === undefined && config.keyPath === undefined
              ? " No password or key is saved for this config."
              : ""),
          );
        }
        return { session, created: true };
      } finally {
        removeConnectProbe(probe);
      }
    },
    tmux_reconnect: async ({ name, session }) => {
      const values = await settings.get();
      if (!values.enableTmux) {
        throw new Error("tmux sessions are disabled in Project Workspace settings");
      }
      const { configs, secrets } = await loadState();
      const config = configs.find((candidate) => candidate.name === name);
      if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
      const exists = await runTmux(["has-session", "-t", session]);
      if (exists.code !== 0) {
        throw new Error(
          `tmux session "${session}" no longer exists. Create it again from the mounts panel.`,
        );
      }
      const port = config.port ?? 22;
      const secret = secrets[config.name] ?? {};
      const { sshCmd, probe } = buildTmuxSshCommand(config, secret);
      try {
        // Respawn the pane with the same ssh command, restarting the dropped
        // connection without recreating the session (its window layout and
        // other state survive).
        await runTmux(["set-option", "-w", "-t", session, "remain-on-exit", "on"]);
        const respawn = await runTmux(["respawn-pane", "-k", "-t", session, sshCmd]);
        if (respawn.code !== 0) {
          throw new Error(
            `tmux respawn-pane failed (exit ${respawn.code}): ${respawn.stderr?.trim() ?? ""}`,
          );
        }
        const outcome = await waitForTmuxConnect(session, probe);
        if (outcome === "dead") {
          await sleep(200);
          const detail = await capturePaneTail(session);
          throw new Error(
            `Could not reconnect SSH in tmux session "${session}" (` +
            `${config.user ? config.user + "@" : ""}${config.host}:${port}).${detail} ` +
            "Check the network, the mount's host, user, port, and key.",
          );
        }
        return { reconnected: true };
      } finally {
        removeConnectProbe(probe);
      }
    },
    tmux_delete: async ({ name, session }) => {
      const values = await settings.get();
      if (!values.enableTmux) {
        throw new Error("tmux sessions are disabled in Project Workspace settings");
      }
      const { configs } = await loadState();
      const config = configs.find((candidate) => candidate.name === name);
      if (config === undefined) throw new Error(`No SSH connection config named "${name}". Run "bb project-workspace list".`);
      const result = await runTmux(["kill-session", "-t", session]);
      if (result.code !== 0 && isTmuxSessionGone(result)) return { deleted: true };
      if (result.code !== 0) {
        throw new Error(
          `tmux kill-session failed (exit ${result.code}): ${result.stderr?.trim() ?? ""}`,
        );
      }
      return { deleted: true };
    },
  });

  // -- CLI (`bb project-workspace …`) ---------------------------------------------------
  const cli = defineCli({
    name: "project-workspace",
    summary: "Mount remote directories over SSH and browse, open, and edit files via SFTP",
    commands: {
      list: cliCommand({
        summary: "List SSH connection configs and connection state",
        options: { json: { type: "boolean", description: "Print JSON" } },
        run: async ({ options }) => {
          const { configs, secrets } = await loadState();
          if (options.json) {
            return { exitCode: 0, stdout: JSON.stringify(configs.map((config) => configView(config, secrets))) };
          }
          if (configs.length === 0) {
            return {
              exitCode: 0,
              stdout:
                "No SSH connection configs. Add one with\n" +
                "  bb plugin config project-workspace set configs '[{\"name\":\"myhost\",\"host\":\"10.0.0.5\",\"user\":\"deploy\",\"root\":\"/\"}]'",
            };
          }
          const lines = configs.map((config) => {
            const state = manager.isConnected(config.name) ? "connected" : "disconnected";
            return `${state.padEnd(13)} ${config.name.padEnd(24)} ${config.host} :${config.root}`;
          });
          return { exitCode: 0, stdout: lines.join("\n") };
        },
      }),
      export: cliCommand({
        summary: "Export all configs + secrets as JSON to stdout",
        options: { file: { type: "string", description: "Write to this file instead of stdout" } },
        run: async ({ options }) => {
          const state = await loadState();
          const json = encodeConnectionFile(state.configs, state.secrets);
          if (options.file !== undefined) {
            writeFileSync(options.file, json, "utf8");
            return { exitCode: 0, stdout: `Exported ${state.configs.length} configs to ${options.file}` };
          }
          return { exitCode: 0, stdout: json };
        },
      }),
      import: cliCommand({
        summary: "Import configs from a JSON file (merge: same names replace)",
        positionals: [
          { name: "file", description: 'Path to an exported JSON file (or "-" for stdin)', required: true },
        ],
        run: async ({ positionals }) => {
          try {
            const raw =
              positionals.file === "-"
                ? readFileSync(0, "utf8")
                : readFileSync(positionals.file, "utf8");
            const { added, updated } = await applyConfigs(parseConnectionFile(raw));
            return {
              exitCode: 0,
              stdout: `Imported ${added + updated} configs (${added} added, ${updated} updated)`,
            };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      connect: cliCommand({
        summary: "Open the SSH connection for a config",
        positionals: [{ name: "name", description: "Config name", required: true }],
        run: async ({ positionals }) => {
          try {
            const info = await connectMount(positionals.name);
            publishState(info.name, true);
            return {
              exitCode: 0,
              stdout: `Connected to ${info.user}@${info.host}:${info.port}, mounted ${info.root}`,
            };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      disconnect: cliCommand({
        summary: "Close the SSH connection for a config",
        positionals: [{ name: "name", description: "Config name", required: true }],
        run: async ({ positionals }) => {
          const closed = await manager.disconnect(positionals.name);
          publishState(positionals.name, false);
          return {
            exitCode: 0,
            stdout: closed ? `Disconnected ${positionals.name}` : `${positionals.name} was not connected`,
          };
        },
      }),
      test: cliCommand({
        summary: "Verify the SSH connection (auth + SFTP + root) for a config",
        positionals: [{ name: "name", description: "Config name", required: true }],
        run: async ({ positionals }) => {
          try {
            const latencyMs = await testConnection(positionals.name);
            return { exitCode: 0, stdout: `OK (${latencyMs} ms)` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      ls: cliCommand({
        summary: "List a remote directory (relative to the mount root)",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "path", description: "Remote path (default: mount root)" },
        ],
        run: async ({ positionals }) => {
          const path = positionals.path ?? ".";
          try {
            await guardPaths(positionals.name, [path]);
            const { entries, truncated } = await withMount(positionals.name, async (session, root) => {
              const listed = await session.listDir(resolveRemote(root, path));
              return {
                entries: listed.slice(0, CLI_LIST_MAX_ENTRIES),
                truncated: listed.length > CLI_LIST_MAX_ENTRIES,
              };
            });
            const lines = entries.map((entry) => {
              const kind = entry.kind === "dir" ? "d" : entry.kind === "link" ? "l" : "-";
              const size = entry.kind === "dir" ? "" : String(entry.size);
              const mtime = entry.mtimeMs === null ? "" : formatMtime(entry.mtimeMs);
              return `${kind} ${size.padStart(10)} ${mtime.padEnd(17)} ${entry.name}`;
            });
            const header = `${path === "." ? "/" : path}:\n`;
            const body = lines.length === 0 ? "(empty)" : lines.join("\n");
            const tail = truncated ? `\n… ${entries.length} entries shown (truncated)` : "";
            return { exitCode: 0, stdout: `${header}${body}${tail}\n` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      cat: cliCommand({
        summary: "Print a remote text file to stdout",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "path", description: "Remote path", required: true },
        ],
        run: async ({ positionals }) => {
          try {
            await guardPaths(positionals.name, [positionals.path]);
            const result = await withMount(positionals.name, async (session, root) => {
              const abs = resolveRemote(root, positionals.path);
              const { buffer, mtimeMs } = await session.readFile(abs, MAX_FILE_BYTES);
              const isBinary = isBinaryBuffer(buffer);
              return {
                content: isBinary ? "" : buffer.toString("utf8"),
                isBinary,
                size: buffer.length,
                mtimeMs,
              };
            });
            if (result.isBinary) {
              return {
                exitCode: 1,
                stderr: `cat ${positionals.path}: binary file (${result.size} bytes), refusing to print`,
              };
            }
            return { exitCode: 0, stdout: result.content };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      write: cliCommand({
        summary: "Write text to a remote file (overwrites)",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "path", description: "Remote path", required: true },
        ],
        options: { content: { type: "string", description: "Text to write", required: true } },
        run: async ({ positionals, options }) => {
          try {
            await guardPaths(positionals.name, [positionals.path]);
            const buffer = Buffer.from(options.content, "utf8");
            if (buffer.byteLength > MAX_FILE_BYTES) {
              throw new Error(`Content too large: ${buffer.byteLength} bytes (max ${MAX_FILE_BYTES})`);
            }
            const { size } = await withMount(positionals.name, (session, root) =>
              session.writeFile(resolveRemote(root, positionals.path), buffer),
            );
            fileChanged(positionals.name, [positionals.path]);
            return { exitCode: 0, stdout: `Wrote ${size} bytes to ${positionals.path}` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      mkdir: cliCommand({
        summary: "Create a remote directory",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "path", description: "Remote path", required: true },
        ],
        run: async ({ positionals }) => {
          try {
            await guardPaths(positionals.name, [positionals.path]);
            await withMount(positionals.name, (session, root) =>
              session.mkdir(resolveRemote(root, positionals.path)),
            );
            fileChanged(positionals.name, [positionals.path]);
            return { exitCode: 0, stdout: `Created ${positionals.path}` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      rm: cliCommand({
        summary: "Delete a remote file or directory (recursive)",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "path", description: "Remote path", required: true },
        ],
        run: async ({ positionals }) => {
          try {
            await guardPaths(positionals.name, [positionals.path]);
            await withMount(positionals.name, (session, root) =>
              session.delete(resolveRemote(root, positionals.path)),
            );
            fileChanged(positionals.name, [positionals.path]);
            return { exitCode: 0, stdout: `Deleted ${positionals.path}` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
      mv: cliCommand({
        summary: "Move/rename a remote file or directory",
        positionals: [
          { name: "name", description: "Config name", required: true },
          { name: "from", description: "Source path", required: true },
          { name: "to", description: "Destination path", required: true },
        ],
        run: async ({ positionals }) => {
          try {
            await guardPaths(positionals.name, [positionals.from, positionals.to]);
            await withMount(positionals.name, (session, root) =>
              session.rename(
                resolveRemote(root, positionals.from),
                resolveRemote(root, positionals.to),
              ),
            );
            fileChanged(positionals.name, [positionals.from, positionals.to]);
            return { exitCode: 0, stdout: `Moved ${positionals.from} → ${positionals.to}` };
          } catch (error) {
            throw cliError(error);
          }
        },
      }),
    },
  });
  bb.cli.register(cli);

  bb.onDispose(() => {
    manager.closeAll();
    bb.log.info("disposed");
  });
}
