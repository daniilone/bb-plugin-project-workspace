// Factory-level tests: settings/RPC wiring and CLI surfaces through the
// official fake plugin host. Live SSH/SFTP behavior lives in sftp.test.ts
// and is exercised end-to-end by the smoke script.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import plugin, { rpcContract } from "../server";
import type { ConfigView } from "../contract";

// The fake host validates every call against the registered contract schemas
// at the boundary, so the result is the method's declared output shape.
async function callRpc<T>(
  harness: FakePluginHarness,
  method: string,
  input: unknown,
): Promise<T> {
  return (await harness.behavior.callRpc(method, input)) as T;
}

type ConfigsResult = { configs: ConfigView[] };

function makeConfig(overrides: Record<string, unknown> = {}) {
  return { name: "prod", host: "example.com", user: "deploy", root: "/srv/app", ...overrides };
}

async function setup(settings: Record<string, string | number | boolean> = {}) {
  const { configs, secrets, ...pluginSettings } = settings;
  const fake = createFakePluginHost({
    pluginId: "project-workspace",
    settings: pluginSettings,
  });
  if (typeof configs === "string") {
    await fake.bb.storage.kv.set("ssh-configs", JSON.parse(configs));
  }
  if (typeof secrets === "string") {
    await fake.bb.storage.kv.set("ssh-secrets", JSON.parse(secrets));
  }
  await plugin(fake.bb);
  return fake;
}

describe("RPC", () => {
  it("lists no configs by default and persists saved ones", async () => {
    const { harness } = await setup();
    const empty = await callRpc<ConfigsResult>(harness, "configs_list", null);
    expect(empty).toEqual({ configs: [] });

    const saved = await callRpc<ConfigsResult>(harness, "configs_save", {
      configs: [makeConfig()],
    });
    expect(saved.configs).toEqual([{ ...makeConfig(), connected: false, connectionState: "disconnected", hasPassword: false }]);

    const listed = await callRpc<ConfigsResult>(harness, "configs_list", null);
    expect(listed.configs).toHaveLength(1);
    expect(listed.configs[0]).toMatchObject({
      name: "prod",
      host: "example.com",
      user: "deploy",
      hasPassword: false,
    });
    expect(harness.realtimeSignals.some((signal) => signal.channel === "project-workspace-changed")).toBe(true);
  });

  it("rejects duplicate names and invalid fields with clear errors", async () => {
    const { harness } = await setup();
    await expect(
      harness.behavior.callRpc("configs_save", {
        configs: [makeConfig(), makeConfig()],
      }),
    ).rejects.toThrow(/Duplicate config name "prod"/);

    await expect(
      harness.behavior.callRpc("configs_save", {
        configs: [{ name: "", host: "x" }],
      }),
    ).rejects.toThrow(/rpc input validation failed/);

    // Secrets belong in secrets_set, not in the config (strict schema).
    await expect(
      harness.behavior.callRpc("configs_save", {
        configs: [makeConfig({ password: "hunter2" })],
      }),
    ).rejects.toThrow(/rpc input validation failed/);
  });

  it("sets, keeps, and clears passwords via secrets_set", async () => {
    const { harness } = await setup({ configs: JSON.stringify([makeConfig()]) });

    const set = await callRpc<{ hasPassword: boolean }>(harness, "secrets_set", {
      name: "prod",
      password: "s3cret",
    });
    expect(set).toEqual({ hasPassword: true });
    const listed = await callRpc<ConfigsResult>(harness, "configs_list", null);
    expect(listed.configs[0]?.hasPassword).toBe(true);
    // The value itself never appears in views.
    expect(JSON.stringify(listed)).not.toContain("s3cret");

    const clear = await callRpc<{ hasPassword: boolean }>(harness, "secrets_set", {
      name: "prod",
      password: null,
    });
    expect(clear).toEqual({ hasPassword: false });

    await expect(
      harness.behavior.callRpc("secrets_set", { name: "ghost", password: "x" }),
    ).rejects.toThrow(/No SSH connection config named "ghost"/);
  });

  it("reports confirmDelete setting and keeps legacy session/tmux flags off", async () => {
    const { harness } = await setup();
    const result = await callRpc<{
      sessionRememberSeconds: number;
      enableTmux: boolean;
      confirmDelete: boolean;
    }>(harness, "settings_get", null);
    expect(result).toEqual({
      sessionRememberSeconds: 0,
      enableTmux: false,
      confirmDelete: true,
    });

    const customized = await setup({
      confirmDelete: false,
    });
    const resultCustom = await callRpc<{
      sessionRememberSeconds: number;
      enableTmux: boolean;
      confirmDelete: boolean;
    }>(customized.harness, "settings_get", null);
    expect(resultCustom).toEqual({
      sessionRememberSeconds: 0,
      enableTmux: false,
      confirmDelete: false,
    });
  });

  it("keeps tmux operations disabled", async () => {
    const { harness } = await setup();
    const listResult = await callRpc<{ sessions: unknown[] }>(harness, "tmux_list", { name: "prod" });
    expect(listResult).toEqual({ sessions: [] });

    await expect(
      callRpc(harness, "tmux_create", { name: "prod", session: "test" }),
    ).rejects.toThrow(/tmux sessions are not supported/);

    await expect(
      callRpc(harness, "tmux_reconnect", { name: "prod", session: "test" }),
    ).rejects.toThrow(/tmux sessions are not supported/);

    await expect(
      callRpc(harness, "tmux_delete", { name: "prod", session: "test" }),
    ).rejects.toThrow(/tmux sessions are not supported/);
  });

  it("disconnects unknown mounts harmlessly and validates input", async () => {
    const { harness } = await setup();
    const result = await callRpc<{ disconnected: boolean }>(
      harness,
      "mounts_disconnect",
      { name: "ghost" },
    );
    expect(result).toEqual({ disconnected: false });
    await expect(harness.behavior.callRpc("fs_list", { mount: "ghost", path: "." })).rejects.toThrow(
      /No SSH connection config named "ghost"/,
    );
  });

  it("tests unknown mounts with a clear error", async () => {
    const { harness } = await setup();
    await expect(harness.behavior.callRpc("mounts_test", { name: "ghost" })).rejects.toThrow(
      /No SSH connection config named "ghost"/,
    );
  });

  it("refuses traversal in paths before any connection is attempted", async () => {
    const { harness } = await setup({ configs: JSON.stringify([makeConfig()]) });
    await expect(
      harness.behavior.callRpc("fs_read", { mount: "prod", path: "../etc/passwd" }),
    ).rejects.toThrow(/escapes the mount root/);
    await expect(
      harness.behavior.callRpc("fs_read", { mount: "prod", path: "/etc/passwd" }),
    ).rejects.toThrow(/relative to the mount root/);
    await expect(harness.behavior.callRpc("fs_index", { mount: "prod", path: "../escape" })).rejects.toThrow(/escapes the mount root/);
    await expect(
      harness.behavior.callRpc("fs_rename", { mount: "prod", from: "a", to: "../../etc/passwd" }),
    ).rejects.toThrow(/escapes the mount root/);
  });

  it("imports configs as an upsert merge and reports counts", async () => {
    const { harness } = await setup({ configs: JSON.stringify([makeConfig()]) });
    const result = await callRpc<{ added: number; updated: number; configs: ConfigView[] }>(
      harness,
      "configs_import",
      {
        configs: [
          makeConfig({ host: "new.example.com" }),
          makeConfig({ name: "dev", host: "dev.example.com" }),
        ],
      },
    );
    expect(result.added).toBe(1);
    expect(result.updated).toBe(1);
    const listed = await callRpc<ConfigsResult>(harness, "configs_list", null);
    expect(listed.configs.map((config) => config.name)).toEqual(["prod", "dev"]);
    expect(listed.configs[0]?.host).toBe("new.example.com");
    expect(harness.realtimeSignals.some((signal) => signal.channel === "project-workspace-changed")).toBe(true);
  });

  it("rejects duplicate names and the config cap on import", async () => {
    const { harness } = await setup();
    await expect(
      harness.behavior.callRpc("configs_import", {
        configs: [makeConfig(), makeConfig()],
      }),
    ).rejects.toThrow(/Duplicate config name "prod"/);

    const full = await setup({
      configs: JSON.stringify(
        Array.from({ length: 64 }, (_, i) => makeConfig({ name: `c${i}`, host: "x" })),
      ),
    });
    await expect(
      full.harness.behavior.callRpc("configs_import", {
        configs: [makeConfig({ name: "extra" })],
      }),
    ).rejects.toThrow(/64 config limit/);
  });

  it("exports configs with their saved passwords", async () => {
    const { harness } = await setup({
      configs: JSON.stringify([makeConfig()]),
      secrets: JSON.stringify({ prod: { password: "s3cret", passphrase: "ph" } }),
    });
    const json = await callRpc<string>(harness, "configs_export", null);
    expect(JSON.parse(json)).toEqual({
      version: 1,
      configs: [{ ...makeConfig(), secrets: { password: "s3cret", passphrase: "ph" } }],
    });
  });

  it("imports saved passwords and persists them", async () => {
    const { harness } = await setup({
      configs: JSON.stringify([makeConfig(), makeConfig({ name: "dev", host: "dev.example.com" })]),
      secrets: JSON.stringify({ prod: { password: "old" } }),
    });
    const result = await callRpc<{ added: number; updated: number; configs: ConfigView[] }>(
      harness,
      "configs_import",
      {
        configs: [
          makeConfig({ secrets: { password: "new" } }),
          makeConfig({ name: "dev", host: "dev.example.com" }),
        ],
      },
    );
    expect(result.added).toBe(0);
    expect(result.updated).toBe(2);
    const listed = await callRpc<ConfigsResult>(harness, "configs_list", null);
    expect(listed.configs.find((config) => config.name === "prod")?.hasPassword).toBe(true);
    expect(listed.configs.find((config) => config.name === "dev")?.hasPassword).toBe(false);
    // The secret setting was actually written: re-export carries the new value.
    const reexported = JSON.parse(await callRpc<string>(harness, "configs_export", null));
    expect(reexported.configs[0]?.secrets).toEqual({ password: "new" });
  });

  it("declares the expected methods", () => {
    expect(Object.keys(rpcContract)).toEqual(
      expect.arrayContaining([
        "configs_list",
        "configs_save",
        "configs_export",
        "secrets_set",
        "settings_get",
        "mounts_connect",
        "mounts_disconnect",
        "mounts_test",
        "fs_list",
        "fs_read",
        "fs_write",
        "fs_mkdir",
        "fs_delete",
        "fs_rename",
      ]),
    );
  });
});

describe("CLI", () => {
  it("lists configs (with connection state) and prints a hint when empty", async () => {
    const { harness } = await setup();
    const empty = await harness.behavior.runCli(["list"]);
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toContain("No SSH connection configs");

    const withConfig = await setup({ configs: JSON.stringify([makeConfig()]) });
    const listed = await withConfig.harness.behavior.runCli(["list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toMatch(/disconnected\s+prod\s+example\.com/);
    const json = await withConfig.harness.behavior.runCli(["list", "--json"]);
    expect(JSON.parse(json.stdout)).toEqual([
      { ...makeConfig(), connected: false, connectionState: "disconnected", hasPassword: false },
    ]);
  });

  it("fails clearly for unknown configs", async () => {
    const { harness } = await setup();
    for (const args of [
      ["connect", "nope"],
      ["ls", "nope"],
      ["cat", "nope", "x"],
      ["write", "nope", "x", "--content", "hi"],
      ["mkdir", "nope", "x"],
      ["rm", "nope", "x"],
      ["mv", "nope", "a", "b"],
    ]) {
      const result = await harness.behavior.runCli(args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('No SSH connection config named "nope"');
    }
    const bad = await harness.behavior.runCli(["frobnicate"]);
    expect(bad.exitCode).toBe(1);
  });

  it("disconnect on a never-connected mount reports that harmlessly", async () => {
    const { harness } = await setup();
    const result = await harness.behavior.runCli(["disconnect", "nope"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("was not connected");
  });

  it("exports configs with secrets as JSON and imports them back as updates", async () => {
    const { harness } = await setup({
      configs: JSON.stringify([makeConfig()]),
      secrets: JSON.stringify({ prod: { password: "s3cret" } }),
    });
    const exported = await harness.behavior.runCli(["export"]);
    expect(exported.exitCode).toBe(0);
    expect(JSON.parse(exported.stdout)).toEqual({
      version: 1,
      configs: [{ ...makeConfig(), secrets: { password: "s3cret" } }],
    });

    const dir = mkdtempSync(join(tmpdir(), "sshfs-import-"));
    const path = join(dir, "connections.json");
    writeFileSync(path, exported.stdout, "utf8");
    try {
      const merged = await harness.behavior.runCli(["import", path]);
      expect(merged.exitCode).toBe(0);
      expect(merged.stdout).toMatch(/Imported 1 configs \(0 added, 1 updated\)/);
      const reexported = await harness.behavior.runCli(["export"]);
      expect(JSON.parse(reexported.stdout)).toEqual({
        version: 1,
        configs: [{ ...makeConfig(), secrets: { password: "s3cret" } }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports new configs (view fields stripped) and rejects bad files", async () => {
    const { harness } = await setup({ configs: JSON.stringify([makeConfig()]) });
    const dir = mkdtempSync(join(tmpdir(), "sshfs-import-"));
    const good = join(dir, "good.json");
    writeFileSync(
      good,
      JSON.stringify({
        version: 1,
        configs: [
          makeConfig(),
          makeConfig({ name: "dev", host: "dev.example.com", connected: true, hasPassword: true }),
        ],
      }),
      "utf8",
    );
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "not json", "utf8");
    try {
      const imported = await harness.behavior.runCli(["import", good]);
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout).toMatch(/Imported 2 configs \(1 added, 1 updated\)/);
      const listed = await callRpc<ConfigsResult>(harness, "configs_list", null);
      expect(listed.configs).toHaveLength(2);

      const rejected = await harness.behavior.runCli(["import", bad]);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stderr).toMatch(/Not valid JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe("download route", () => {
  it("rejects a missing mount/path and an unknown mount", async () => {
    const { harness } = await setup();

    const missing = await harness.behavior.fetchHttp("GET", "/download");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "Download requires a valid mount and path" });

    const unknown = await harness.behavior.fetchHttp(
      "GET",
      "/download?mount=ghost&path=.",
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'No SSH connection config named "ghost".' });
  });
});

describe("project workspace settings", () => {
  it("stores one project workspace independently of another project", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "project-workspace",
      sdk: { projects: { get: async ({ projectId }) => ({ id: projectId }) as never } },
    });
    await bb.storage.kv.set("ssh-configs", [makeConfig(), makeConfig({ name: "staging", protocol: "ftp" })]);
    await plugin(bb);
    try {
      const workspace = {
        mount: "prod", activeMapping: "web", mappings: [{ id: "web", name: "Website", remoteRoot: "public" }],
      };
      const result = await harness.behavior.fetchHttp("POST", "/project-workspace?project=proj_one", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(workspace),
      });
      expect(await result.json()).toEqual({ workspace });
      await expect((await harness.behavior.fetchHttp("GET", "/project-workspace?project=proj_one")).json()).resolves.toEqual({ workspace });
      await expect((await harness.behavior.fetchHttp("GET", "/project-workspace?project=proj_two")).json()).resolves.toEqual({ workspace: null });
      const setLocalPath = (localRoot: string) => harness.behavior.fetchHttp("POST", "/project-workspace?project=proj_one", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...workspace, mappings: [{ ...workspace.mappings[0], localRoot }] }),
      });
      expect((await setLocalPath("../outside")).status).toBe(400);
      expect((await setLocalPath("C:\\outside")).status).toBe(400);
      const updated = await setLocalPath("./src/assets/");
      expect(await updated.json()).toEqual({
        workspace: { ...workspace, mappings: [{ ...workspace.mappings[0], localRoot: "src/assets" }] },
      });

      const staging = { ...workspace, mount: "staging", activeMapping: "", mappings: [], otherServers: [workspace] };
      const saveWorkspace = (value: unknown) => harness.behavior.fetchHttp("POST", "/project-workspace?project=proj_one", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });
      expect(await (await saveWorkspace(staging)).json()).toEqual({ workspace: staging });
      expect((await saveWorkspace({ ...staging, otherServers: [workspace, workspace] })).status).toBe(400);
      const escaping = { ...workspace, mappings: [{ ...workspace.mappings[0], remoteRoot: "../outside" }] };
      expect((await saveWorkspace({ ...staging, otherServers: [escaping] })).status).toBe(400);
      await expect((await harness.behavior.fetchHttp("GET", "/project-workspace?project=proj_one")).json()).resolves.toEqual({ workspace: staging });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

describe("project thread sections", () => {
  it("isolates sections and assignments by project, including changes to legacy sections", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "project-workspace",
      sdk: {
        projects: { get: async ({ projectId }) => ({ id: projectId }) as never },
        threads: { get: async ({ threadId }) => ({
          id: threadId, projectId: threadId === "thr_one" ? "proj_one" : "proj_two", sectionId: "sec_shared",
        }) as never },
        threadSections: { list: async () => [{ id: "sec_shared", name: "Shared" }] as never },
      },
    });
    await plugin(bb);
    const route = (project: string) => "/project-sections?project=" + project;
    const change = (project: string, action: object) => harness.behavior.fetchHttp("POST", route(project), {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(action),
    });
    const read = async (project: string) => (await harness.behavior.fetchHttp("GET", route(project))).json();
    try {
      const first = await change("proj_one", { action: "create", name: "Work" });
      expect(first.status).toBe(200);
      const { id } = (await first.json()).sections[0];
      expect((await read("proj_two")).sections).toEqual([]);

      const second = await change("proj_two", { action: "create", name: "Work" });
      expect(second.status).toBe(200);
      expect((await second.json()).sections[0].id).not.toBe(id);
      expect((await change("proj_two", { action: "rename", id, name: "Other" })).status).toBe(404);
      expect((await change("proj_one", { action: "assign", id, threadId: "thr_two" })).status).toBe(404);

      const writes = await Promise.all([
        change("proj_one", { action: "assign", id, threadId: "thr_one" }),
        change("proj_one", { action: "rename", id: "sec_shared", name: "Local name" }),
      ]);
      expect(writes.map(({ status }) => status)).toEqual([200, 200]);
      expect(await read("proj_one")).toMatchObject({
        sections: [{ id, name: "Work" }],
        assignments: { thr_one: id },
        legacyNames: { sec_shared: "Local name" },
      });
      expect(await read("proj_two")).toMatchObject({ assignments: {}, legacyNames: {} });

      expect((await change("proj_one", { action: "delete", id })).status).toBe(200);
      expect(await read("proj_one")).toMatchObject({ sections: [], assignments: { thr_one: null } });
      expect((await read("proj_two")).sections).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

describe("upload route", () => {
  it("rejects a missing mount/path and an unknown mount", async () => {
    const { harness } = await setup();

    const missing = await harness.behavior.fetchHttp("POST", "/upload");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "Upload requires a valid mount and path" });

    const unknown = await harness.behavior.fetchHttp(
      "POST",
      "/upload?mount=ghost&path=a.txt",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: "" }),
      },
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'No SSH connection config named "ghost".' });
  });

  it("rejects a non-numeric offset before connecting", async () => {
    const { harness } = await setup();
    const bad = await harness.behavior.fetchHttp(
      "POST",
      "/upload?mount=ghost&path=a.txt&offset=nope",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: "" }),
      },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Upload requires a valid mount and path" });
  });
});
