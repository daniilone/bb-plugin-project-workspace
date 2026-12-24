// SSH FS config helpers: host validation and ssh2 connection options.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ConnectConfig } from "ssh2";
import {
  secretsSchema,
  type ConfigSecrets,
  type SshFsConfig,
} from "../contract";
import { validateConfigList } from "./connection-file";
import { normalizeRoot } from "./paths";

export type ConnectionOptions = ConnectConfig & { protocol?: "ftp" };

/**
 * Full ssh2 options for one config, with secrets applied. The SSH username
 * always comes from the `user` field — `host` is the host only.
 */
export function sshConnectConfig(
  config: SshFsConfig,
  secrets: ConfigSecrets,
): ConnectionOptions {
  const user = config.user;
  if (!user) throw new Error(`No ${config.protocol === "ftp" ? "FTP" : "SSH"} user for "${config.host}" (set "user" in the config)`);
  const secret = secrets[config.name] ?? {};

  if (config.protocol === "ftp") {
    return { protocol: "ftp", host: config.host, port: config.port ?? 21, username: user, password: secret.password };
  }

  const options: ConnectConfig = {
    host: config.host,
    port: config.port ?? 22,
    username: user,
    readyTimeout: 20_000,
    // Detect a silently dead transport (Wi-Fi drop, NAT timeout) instead of
    // hanging on a zombie socket forever: send a keepalive every 15 s and give
    // up after 6 unanswered ones (~90 s). Without this, ssh2 waits on TCP
    // retransmits for minutes and the mount still reads as "connected".
    keepaliveInterval: 15_000,
    keepaliveCountMax: 6,
  };

  // Explicit credentials win: keyPath/password auth, else ssh-agent (the
  // vscode-sshfs default). Mixing agent + password makes ssh2 attempt the
  // agent first and fail confusingly when it holds no matching key.
  const auth = config.auth ?? (config.keyPath ? "key" : secret.password ? "password" : "agent");
  if (auth === "key") {
    if (!config.keyPath) throw new Error("Private key path is required");
    const path = config.keyPath.replace(/^~(?=\/|\\|$)/, process.env.HOME || homedir());
    if (!existsSync(path)) throw new Error(`Private key not found: ${config.keyPath}`);
    options.privateKey = readFileSync(path);
    if (secret.passphrase) options.passphrase = secret.passphrase;
  } else if (auth === "password") {
    options.password = secret.password;
  } else {
    options.agent = process.env.SSH_AUTH_SOCK;
  }
  return options;
}

/** Validate a full config list; throws with a readable first problem. */
export function validateConfigs(configs: unknown): SshFsConfig[] {
  return validateConfigList(configs);
}

/** Parse the secret JSON setting into a typed map. */
export function parseSecrets(raw: string | undefined): ConfigSecrets {
  if (!raw || raw.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The secrets setting must be a JSON object");
  }
  const parsed = secretsSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Invalid secrets: ${parsed.error.issues[0]?.message ?? "bad JSON shape"}`,
    );
  }
  return parsed.data;
}

/** Normalize a saved config list: default root, stripped empties, stable order. */
export function normalizeConfigs(configs: SshFsConfig[]): SshFsConfig[] {
  return configs.map((config) => ({
    ...config,
    group: config.group?.trim() || undefined,
    user: config.user?.trim() || undefined,
    port: config.port,
    root: normalizeRoot(config.root),
    keyPath: config.keyPath?.trim() || undefined,
  }));
}
