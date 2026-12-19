import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  WORKSPACE_HIERARCHY_CHANGED,
  WORKSPACE_HIERARCHY_ROUTE,
  isBackingProjectId,
  workspaceHierarchyResponseSchema,
} from "../lib/workspace-hierarchy";
import { registerWorkspaceHierarchy } from "../lib/workspace-hierarchy-server";
import {
  environmentThreadsPath,
  parseWorkspaceScopeRoute,
  spaceThreadsPath,
} from "../components/workspace-route";

type FakeProject = {
  id: string;
  name: string;
  sources: Array<{ id: string; hostId: string; path: string; isDefault: boolean }>;
};

type FakeFolder = { id: string; projectSourceId: string; path: string };
type FakeThread = { id: string; projectId: string; archivedAt: number | null };

function createFakeApi() {
  const kv = new Map<string, unknown>();
  const routes = new Map<string, (ctx: { req: Request }) => Promise<Response>>();
  const published: Array<{ channel: string; payload: unknown }> = [];
  const projects = new Map<string, FakeProject>([
    ["proj_back", { id: "proj_back", name: "Backend", sources: [{ id: "src_back", hostId: "host_1", path: "/repos/back", isDefault: true }] }],
    ["proj_front", { id: "proj_front", name: "Frontend", sources: [{ id: "src_front", hostId: "host_1", path: "/repos/front", isDefault: true }] }],
  ]);
  const folders = new Map<string, FakeFolder[]>();
  const threads = new Map<string, FakeThread>();
  let nextProjNum = 1;
  let nextFolderNum = 1;

  const bb = {
    storage: {
      kv: {
        get: vi.fn(async (key: string) => kv.get(key)),
        set: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
      },
    },
    http: {
      route: vi.fn((method: string, path: string, handler: (ctx: { req: Request }) => Promise<Response>) => {
        routes.set(`${method} ${path}`, handler);
      }),
    },
    realtime: {
      publish: vi.fn((channel: string, payload: unknown) => {
        published.push({ channel, payload });
      }),
    },
    sdk: {
      hosts: {
        list: vi.fn(async () => [{ id: "host_1", name: "Local", status: "connected" }]),
      },
      projects: {
        list: vi.fn(async () => Array.from(projects.values())),
        get: vi.fn(async ({ projectId }: { projectId: string }) => {
          const project = projects.get(projectId);
          if (!project) throw new Error("Not found");
          return project;
        }),
        create: vi.fn(async ({ name, source }: { name: string; source: { hostId: string; path: string } }) => {
          const id = `proj_scope_${nextProjNum++}`;
          const created: FakeProject = {
            id,
            name,
            sources: [{ id: `src_${id}`, hostId: source.hostId, path: source.path, isDefault: true }],
          };
          projects.set(id, created);
          return created;
        }),
        update: vi.fn(async ({ projectId, name }: { projectId: string; name?: string }) => {
          const project = projects.get(projectId);
          if (!project) throw new Error("Not found");
          if (name !== undefined) project.name = name;
          return project;
        }),
        delete: vi.fn(async ({ projectId }: { projectId: string }) => {
          projects.delete(projectId);
          folders.delete(projectId);
          for (const [tid, thread] of threads) {
            if (thread.projectId === projectId) threads.delete(tid);
          }
          return { ok: true };
        }),
        sources: {
          experimental_folders: {
            list: vi.fn(async ({ projectId }: { projectId: string }) => folders.get(projectId) ?? []),
            add: vi.fn(async ({ projectId, sourceId, path }: { projectId: string; sourceId: string; path: string }) => {
              const entry: FakeFolder = { id: `fld_${nextFolderNum++}`, projectSourceId: sourceId, path };
              const list = folders.get(projectId) ?? [];
              list.push(entry);
              folders.set(projectId, list);
              return entry;
            }),
            remove: vi.fn(async ({ projectId, folderId }: { projectId: string; folderId: string }) => {
              const list = folders.get(projectId) ?? [];
              folders.set(projectId, list.filter((item) => item.id !== folderId));
              return { ok: true };
            }),
          },
        },
      },
      threads: {
        list: vi.fn(async ({ projectId, archived }: { projectId?: string; archived?: boolean }) =>
          Array.from(threads.values()).filter((t) =>
            (projectId === undefined || t.projectId === projectId)
            && (archived === undefined || (t.archivedAt !== null) === archived),
          ),
        ),
        archive: vi.fn(async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (thread) thread.archivedAt = Date.now();
          return { ok: true };
        }),
      },
    },
  } as unknown as BbPluginApi;

  registerWorkspaceHierarchy(bb);

  async function call(method: "GET" | "POST", body?: unknown) {
    const handler = routes.get(`${method} ${WORKSPACE_HIERARCHY_ROUTE}`);
    if (!handler) throw new Error(`Missing route ${method}`);
    const req = new Request(`https://bb.test${WORKSPACE_HIERARCHY_ROUTE}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const res = await handler({ req });
    const json = await res.json();
    return { status: res.status, json };
  }

  return { call, projects, folders, threads, published };
}

describe("workspace hierarchy server & routes", () => {
  it("parses space and environment routes", () => {
    expect(parseWorkspaceScopeRoute(spaceThreadsPath("spc_1"))).toEqual({ kind: "space", id: "spc_1", threadId: undefined });
    expect(parseWorkspaceScopeRoute(spaceThreadsPath("spc_1", "thr_42"))).toEqual({ kind: "space", id: "spc_1", threadId: "thr_42" });
    expect(parseWorkspaceScopeRoute(environmentThreadsPath("wenv_dev"))).toEqual({ kind: "environment", id: "wenv_dev", threadId: undefined });
    expect(parseWorkspaceScopeRoute(environmentThreadsPath("wenv_dev", "thr_7"))).toEqual({ kind: "environment", id: "wenv_dev", threadId: "thr_7" });
    expect(parseWorkspaceScopeRoute("project/proj_1/threads")).toBeNull();
  });

  it("creates spaces and environments, moves projects between them, and syncs extra folders", async () => {
    const api = createFakeApi();

    const createdSpace = await api.call("POST", { action: "create_space", name: "Global App", rootPath: "/scopes/global" });
    expect(createdSpace.status).toBe(200);
    const h1 = workspaceHierarchyResponseSchema.parse(createdSpace.json);
    expect(h1.spaces).toHaveLength(2);
    const defaultSpace = h1.spaces.find((s) => s.isDefault);
    const defaultEnv = h1.environments.find((e) => e.isDefault);
    expect(defaultSpace?.name).toBe("Other Projects");
    expect(defaultEnv?.name).toBe("Projects");
    expect((await api.call("POST", { action: "delete_space", spaceId: defaultSpace!.id })).status).toBe(400);
    expect((await api.call("POST", { action: "delete_environment", environmentId: defaultEnv!.id })).status).toBe(400);

    const space = h1.spaces.find((s) => !s.isDefault)!;
    expect(api.projects.get(space.backingProjectId)?.name).toBe("[Space] Global App");

    const createdDev = await api.call("POST", { action: "create_environment", spaceId: space.id, name: "dev", rootPath: "/scopes/dev" });
    const createdProd = await api.call("POST", { action: "create_environment", spaceId: space.id, name: "prod", rootPath: "/scopes/prod" });
    const h2 = workspaceHierarchyResponseSchema.parse(createdProd.json);
    expect(createdDev.status).toBe(200);
    const spaceEnvs = h2.environments.filter((e) => e.spaceId === space.id);
    expect(spaceEnvs).toHaveLength(2);
    const [dev, prod] = spaceEnvs;
    expect(api.projects.get(dev.backingProjectId)?.name).toBe("[Env] Global App / dev");

    // Assign back and front to dev -> both dev and space get both folders
    await api.call("POST", { action: "assign_project", projectId: "proj_back", environmentId: dev.id });
    await api.call("POST", { action: "assign_project", projectId: "proj_front", environmentId: dev.id });
    expect((api.folders.get(dev.backingProjectId) ?? []).map((f) => f.path).sort()).toEqual(["/repos/back", "/repos/front"]);
    expect((api.folders.get(space.backingProjectId) ?? []).map((f) => f.path).sort()).toEqual(["/repos/back", "/repos/front"]);

    // Move back from dev to prod -> dev loses back, prod gets back, space keeps both
    await api.call("POST", { action: "assign_project", projectId: "proj_back", environmentId: prod.id });
    expect((api.folders.get(dev.backingProjectId) ?? []).map((f) => f.path)).toEqual(["/repos/front"]);
    expect((api.folders.get(prod.backingProjectId) ?? []).map((f) => f.path)).toEqual(["/repos/back"]);
    expect((api.folders.get(space.backingProjectId) ?? []).map((f) => f.path).sort()).toEqual(["/repos/back", "/repos/front"]);

    // Cannot assign a backing project as a child
    const badAssign = await api.call("POST", { action: "assign_project", projectId: space.backingProjectId, environmentId: dev.id });
    expect(badAssign.status).toBe(400);

    // Rename space updates backing names
    await api.call("POST", { action: "rename_space", spaceId: space.id, name: "Platform" });
    expect(api.projects.get(space.backingProjectId)?.name).toBe("[Space] Platform");
    expect(api.projects.get(dev.backingProjectId)?.name).toBe("[Env] Platform / dev");

    // Delete dev with archive -> moves proj_front to default env (does NOT delete proj_front), archives dev threads, resyncs space
    api.threads.set("thr_dev_1", { id: "thr_dev_1", projectId: dev.backingProjectId, archivedAt: null });
    const afterDeleteDev = await api.call("POST", { action: "delete_environment", environmentId: dev.id, threadDisposal: "archive" });
    expect(afterDeleteDev.status).toBe(200);
    const h3 = workspaceHierarchyResponseSchema.parse(afterDeleteDev.json);
    expect(h3.projectAssignments.proj_front).toBe(defaultEnv!.id);
    expect(api.projects.has("proj_front")).toBe(true);
    expect(api.threads.get("thr_dev_1")?.archivedAt).not.toBeNull();
    expect(isBackingProjectId(h3, dev.backingProjectId)).toBe(true);
    expect((api.folders.get(space.backingProjectId) ?? []).map((f) => f.path)).toEqual(["/repos/back"]);

    // Delete space with delete -> moves proj_back to default env (keeps proj_back), deletes backing projects
    const afterDeleteSpace = await api.call("POST", { action: "delete_space", spaceId: space.id, threadDisposal: "delete" });
    expect(afterDeleteSpace.status).toBe(200);
    const h4 = workspaceHierarchyResponseSchema.parse(afterDeleteSpace.json);
    expect(h4.spaces).toHaveLength(1);
    expect(h4.spaces[0].isDefault).toBe(true);
    expect(h4.environments).toHaveLength(1);
    expect(h4.environments[0].isDefault).toBe(true);
    expect(h4.projectAssignments).toEqual({ proj_front: defaultEnv!.id, proj_back: defaultEnv!.id });
    expect(api.projects.has("proj_back")).toBe(true);
    expect(api.projects.has(space.backingProjectId)).toBe(false);
    expect(api.projects.has(prod.backingProjectId)).toBe(false);
    expect(api.published.some((event) => event.channel === WORKSPACE_HIERARCHY_CHANGED)).toBe(true);
  });
});
