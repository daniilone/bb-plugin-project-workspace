// Connection export/import: the JSON file format shared by the UI (Export /
// Import buttons), the `bb project-workspace export` / `bb project-workspace import` CLI commands,
// and the configs_import RPC. Pure (no node imports) so the frontend bundle
// can use it too.
//
// WARNING: the export file may contain plaintext passwords and passphrases.
// Treat it like a credentials file.
import { z } from "zod";
import {
  configSchema,
  MAX_CONFIGS,
  type ConfigSecrets,
  type ImportConfigEntry,
  type SshFsConfig,
} from "../contract";

/** Version of the connection file envelope; bump on breaking format changes. */
export const CONNECTION_FILE_VERSION = 1;

/** One config row as it appears in an export file: secrets may be present. */
export type ConnectionEntry = ImportConfigEntry;

/** Keys produced by `configs_list` / `bb project-workspace list --json`; never stored. */
const VIEW_FIELDS: Record<string, true> = {
  connected: true,
  hasPassword: true,
  hasPassphrase: true,
  connectionState: true,
  secrets: true,
  resolvedRoot: true,
};

/**
 * Drop view-only and secret fields from one config row: used before schema
 * validation (secrets are stored in a separate server-only setting) and
 * before persisting via `configs_save`.
 */
export function stripConfigView(
  config: SshFsConfig & Record<string, unknown>,
): SshFsConfig {
  const cleaned = { ...config };
  for (const field of Object.keys(VIEW_FIELDS)) delete cleaned[field];
  return cleaned as SshFsConfig;
}

/**
 * Validate an untrusted config list (already parsed JSON). Throws with a
 * readable first problem, like before. View fields (`connected`,
 * `hasPassword`) and `secrets` are ignored so files from `bb project-workspace
 * list --json` import too. Entries returned keep their `secrets` intact.
 */
export function validateConfigList(value: unknown): ConnectionEntry[] {
  if (!Array.isArray(value)) {
    throw new Error("Expected a JSON array of configs or an exported file");
  }
  const entries: ConnectionEntry[] = value;
  const cleaned = entries.map((entry) => stripConfigView(entry));
  const parsed = configSchema.array().safeParse(cleaned);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length
      ? `configs${issue.path
          .map((part) => {
            if (typeof part === "number") return `[${part}]`;
            return typeof part === "string" ? `.${part}` : "";
          })
          .join("")}`
      : "configs";
    const suffix = parsed.error.issues.length > 1 ? ` (and ${parsed.error.issues.length - 1} more)` : "";
    throw new Error(`${where}: ${issue?.message ?? "invalid config"}${suffix}`);
  }
  const secretsSchema = z
    .object({
      password: z.string().max(512).optional(),
      passphrase: z.string().max(512).optional(),
    })
    .strict();
  for (const entry of entries) {
    if (entry.secrets !== undefined) {
      const secretParsed = secretsSchema.safeParse(entry.secrets);
      if (!secretParsed.success) {
        const issue = secretParsed.error.issues[0];
        throw new Error(`secrets: ${issue?.message ?? "invalid secrets"}`);
      }
    }
  }
  const seen = new Set<string>();
  for (const config of entries) {
    if (seen.has(config.name)) throw new Error(`Duplicate config name "${config.name}"`);
    seen.add(config.name);
  }
  return entries;
}

/**
 * The canonical export shape: `{ "version": 1, "configs": [...] }`. Each
 * config row carries `secrets` (`password` and/or `passphrase`) when the
 * mount has saved credentials.
 */
export function encodeConnectionFile(
  configs: SshFsConfig[],
  secrets: ConfigSecrets,
): string {
  const entries = configs.map((config) => {
    const secret = secrets[config.name];
    if (!secret || (secret.password === undefined && secret.passphrase === undefined)) {
      return config;
    }
    return {
      ...config,
      secrets: {
        ...(secret.password !== undefined ? { password: secret.password } : {}),
        ...(secret.passphrase !== undefined ? { passphrase: secret.passphrase } : {}),
      },
    };
  });
  return JSON.stringify({ version: CONNECTION_FILE_VERSION, configs: entries }, null, 2);
}

/**
 * Parse an exported connection file: the canonical envelope (any version is
 * rejected unless supported) or a bare array of configs (what `bb project-workspace list
 * --json` emits after `connected`/`hasPassword` are stripped). Returned
 * rows may carry `secrets`.
 */
export function parseConnectionFile(raw: string): ConnectionEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Not valid JSON — export a config list from SSH FS and import that file");
  }
  let entries: ConnectionEntry[];
  if (Array.isArray(value)) {
    entries = validateConfigList(value);
  } else if (value !== null && typeof value === "object") {
    const envelope = value as Record<string, unknown>;
    if (envelope.configs !== undefined || envelope.version !== undefined) {
      if (envelope.version !== CONNECTION_FILE_VERSION) {
        throw new Error(`Unsupported connection file version ${String(envelope.version)}`);
      }
      if (!Array.isArray(envelope.configs)) {
        throw new Error(
          'Expected a JSON array of configs or an exported file {"version":1,"configs":[...]}',
        );
      }
      entries = validateConfigList(envelope.configs);
    } else {
      throw new Error(
        'Expected a JSON array of configs or an exported file {"version":1,"configs":[...]}',
      );
    }
  } else {
    throw new Error(
      'Expected a JSON array of configs or an exported file {"version":1,"configs":[...]}',
    );
  }
  return entries.map((entry) => {
    const cleaned = { ...entry } as Record<string, unknown>;
    for (const field of Object.keys(VIEW_FIELDS)) {
      if (field !== "secrets") delete cleaned[field];
    }
    return cleaned as ConnectionEntry;
  });
}

/**
 * Merge an imported list into the current one, upserting by name (same name
 * replaces; new names append). Enforces the config cap on the result.
 */
export function mergeConfigLists(
  existing: ConnectionEntry[],
  incoming: ConnectionEntry[],
): { configs: ConnectionEntry[]; added: number; updated: number } {
  const byName = new Map<string, ConnectionEntry>();
  for (const config of existing) byName.set(config.name, config);
  let added = 0;
  let updated = 0;
  for (const config of incoming) {
    if (byName.has(config.name)) updated += 1;
    else added += 1;
    byName.set(config.name, config);
  }
  const configs = [...byName.values()];
  if (configs.length > MAX_CONFIGS) {
    throw new Error(
      `Import would exceed the ${MAX_CONFIGS} config limit (${existing.length} existing + ${incoming.length} imported)`,
    );
  }
  return { configs, added, updated };
}