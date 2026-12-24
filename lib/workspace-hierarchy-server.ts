import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { workspaceScopeKey } from "./workspace-extensions";
import {
  DEFAULT_SPACE_NAME,
  WORKSPACE_HIERARCHY_CHANGED,
  WORKSPACE_HIERARCHY_ROUTE,
  defaultSpaceForHierarchy,
  environmentBackingName,
  environmentsForSpace,
  hierarchyActionSchema,
  isBackingProjectId,
  projectIdsForEnvironment,
  projectIdsForSpace,
  spaceBackingName,
  workspaceHierarchySchema,
  type ThreadDisposal,
  type WorkspaceHierarchy,
} from "./workspace-hierarchy";

const HIERARCHY_KV_KEY = "workspace-hierarchy";

export async function readWorkspaceHierarchy(bb: BbPluginApi): Promise<WorkspaceHierarchy> {
  return workspaceHierarchySchema.parse((await bb.storage.kv.get(HIERARCHY_KV_KEY)) ?? {});
}

function defaultScopeDir(scopeId: string): string {
  const dir = join(homedir(), ".bb", "project-workspace-scopes", scopeId);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // If creating locally fails (e.g. remote host), BB project creation will validate the path.
  }
  return dir;
}

function normalizeComparablePath(value: string): string {
  return value.trim().replace(/[\\/]+$/, "");
}

function reorderList<T extends { id: string }>(
  items: T[],
  sourceId: string,
  targetId: string,
  after: boolean,
): T[] {
  if (sourceId === targetId) return items;
  const sourceIndex = items.findIndex((item) => item.id === sourceId);
  const targetIndex = items.findIndex((item) => item.id === targetId);
  if (sourceIndex === -1 || targetIndex === -1) return items;
  const next = items.filter((item) => item.id !== sourceId);
  const insertAt = next.findIndex((item) => item.id === targetId) + (after ? 1 : 0);
  next.splice(insertAt, 0, items[sourceIndex]);
  return next;
}

async function resolveHostId(bb: BbPluginApi, requestedHostId?: string): Promise<string> {
  if (requestedHostId && requestedHostId.trim() !== "") return requestedHostId.trim();
  const hosts = await bb.sdk.hosts.list({ type: "persistent" });
  const preferred = hosts.find((host) => host.status === "connected") ?? hosts[0];
  if (!preferred) {
    throw new Error("Connect a machine in BB to create a space or environment.");
  }
  return preferred.id;
}

async function createBackingProject(
  bb: BbPluginApi,
  scopeId: string,
  backingName: string,
  requestedHostId?: string,
  requestedRootPath?: string,
): Promise<string> {
  const hostId = await resolveHostId(bb, requestedHostId);
  const rootPath = requestedRootPath && requestedRootPath.trim() !== ""
    ? requestedRootPath.trim()
    : defaultScopeDir(scopeId);
  const created = await bb.sdk.projects.create({
    name: backingName,
    source: { type: "local_path", hostId, path: rootPath },
  });
  return created.id;
}

type ProjectSummary = {
  id: string;
  sources?: Array<{ id: string; hostId: string; path: string; isDefault: boolean }>;
};

async function syncBackingProjectFolders(
  bb: BbPluginApi,
  backingProjectId: string,
  childProjectIds: readonly string[],
  projectsById: ReadonlyMap<string, ProjectSummary>,
  warnings: string[],
): Promise<void> {
  try {
    const backing = projectsById.get(backingProjectId) ?? await bb.sdk.projects.get({ projectId: backingProjectId });
    const backingSource = backing.sources?.find((source) => source.isDefault) ?? backing.sources?.[0];
    if (!backingSource) {
      warnings.push(`Could not sync folders for ${backingProjectId}: default source missing.`);
      return;
    }

    const backingRoot = normalizeComparablePath(backingSource.path);
    const desiredByNormalized = new Map<string, string>();
    for (const childId of childProjectIds) {
      const child = projectsById.get(childId) ?? await bb.sdk.projects.get({ projectId: childId }).catch(() => null);
      const childSource = child?.sources?.find((source) => source.isDefault) ?? child?.sources?.[0];
      if (!childSource) continue;
      if (childSource.hostId !== backingSource.hostId) continue;
      const normalized = normalizeComparablePath(childSource.path);
      if (normalized === "" || normalized === backingRoot) continue;
      if (!desiredByNormalized.has(normalized)) desiredByNormalized.set(normalized, childSource.path);
    }

    const existing = await bb.sdk.projects.sources.experimental_folders.list({
      projectId: backingProjectId,
      sourceId: backingSource.id,
    });
    const existingByNormalized = new Map<string, { id: string; path: string }>();
    for (const folder of existing) {
      existingByNormalized.set(normalizeComparablePath(folder.path), folder);
    }

    for (const [normalized, folder] of existingByNormalized) {
      if (!desiredByNormalized.has(normalized)) {
        try {
          await bb.sdk.projects.sources.experimental_folders.remove({
            projectId: backingProjectId,
            sourceId: backingSource.id,
            folderId: folder.id,
          });
        } catch (cause) {
          warnings.push(`Could not remove folder ${folder.path}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    }

    for (const [normalized, rawPath] of desiredByNormalized) {
      if (!existingByNormalized.has(normalized)) {
        try {
          await bb.sdk.projects.sources.experimental_folders.add({
            projectId: backingProjectId,
            sourceId: backingSource.id,
            path: rawPath,
          });
        } catch (cause) {
          warnings.push(`Could not add folder ${rawPath}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    }
  } catch (cause) {
    warnings.push(`Could not sync folders for ${backingProjectId}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

async function listProjectsMap(bb: BbPluginApi): Promise<Map<string, ProjectSummary>> {
  const list = await bb.sdk.projects.list({ includePersonal: false }).catch(() => []);
  return new Map(list.map((project) => [project.id, project]));
}

async function syncScopeIds(
  bb: BbPluginApi,
  state: WorkspaceHierarchy,
  envIds: Iterable<string>,
  spaceIds: Iterable<string>,
  warnings: string[],
): Promise<void> {
  const envSet = new Set(envIds);
  const spaceSet = new Set(spaceIds);
  if (envSet.size === 0 && spaceSet.size === 0) return;
  const projectsById = await listProjectsMap(bb);

  for (const envId of envSet) {
    const env = state.environments.find((item) => item.id === envId);
    if (!env) continue;
    await syncBackingProjectFolders(
      bb,
      env.backingProjectId,
      projectIdsForEnvironment(state, env.id),
      projectsById,
      warnings,
    );
  }

  for (const spaceId of spaceSet) {
    const space = state.spaces.find((item) => item.id === spaceId);
    if (!space) continue;
    await syncBackingProjectFolders(
      bb,
      space.backingProjectId,
      projectIdsForSpace(state, space.id),
      projectsById,
      warnings,
    );
  }
}

async function disposeBackingProject(
  bb: BbPluginApi,
  state: WorkspaceHierarchy,
  backingProjectId: string,
  disposal: ThreadDisposal,
  warnings: string[],
): Promise<void> {
  if (disposal === "delete") {
    try {
      await bb.sdk.projects.delete({ projectId: backingProjectId });
    } catch (cause) {
      warnings.push(`Could not delete backing project ${backingProjectId}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    state.archivedBackingProjectIds = state.archivedBackingProjectIds.filter((id) => id !== backingProjectId);
    return;
  }

  // Archive active threads in the backing project and keep it hidden from regular projects.
  try {
    let offset = 0;
    const limit = 200;
    while (true) {
      const threads = await bb.sdk.threads.list({ projectId: backingProjectId, archived: false, limit, offset });
      for (const thread of threads) {
        if (thread.archivedAt === null) {
          await bb.sdk.threads.archive({ threadId: thread.id }).catch(() => {});
        }
      }
      if (threads.length < limit) break;
      offset += limit;
    }
  } catch (cause) {
    warnings.push(`Could not archive threads for ${backingProjectId}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!state.archivedBackingProjectIds.includes(backingProjectId)) {
    state.archivedBackingProjectIds.push(backingProjectId);
  }
}

export function registerWorkspaceHierarchy(bb: BbPluginApi) {
  let pendingWrite: Promise<Response> = Promise.resolve(new Response());

  async function ensureDefaultWorkspace(state: WorkspaceHierarchy): Promise<boolean> {
    let changed = false;
    let defaultSpace = defaultSpaceForHierarchy(state);
    if (!defaultSpace) {
      const id = "spc_default";
      try {
        const backingProjectId = await createBackingProject(
          bb,
          id,
          spaceBackingName(DEFAULT_SPACE_NAME),
        );
        defaultSpace = { id, name: DEFAULT_SPACE_NAME, backingProjectId, isDefault: true };
        state.spaces.push(defaultSpace);
        changed = true;
      } catch {
        // No connected host yet — defer default workspace creation until a machine is available.
        return false;
      }
    }

    // Migrate away any legacy built-in default environment (wenv_default) so projects live directly in Other Projects.
    const legacyDefaultEnvs = state.environments.filter((env) => env.isDefault === true || env.id === "wenv_default");
    if (legacyDefaultEnvs.length > 0) {
      const legacyEnvIds = new Set(legacyDefaultEnvs.map((env) => env.id));
      for (const [projectId, targetId] of Object.entries(state.projectAssignments)) {
        if (legacyEnvIds.has(targetId)) {
          state.projectAssignments[projectId] = defaultSpace.id;
        }
      }
      for (const env of legacyDefaultEnvs) {
        if (!state.archivedBackingProjectIds.includes(env.backingProjectId)) {
          state.archivedBackingProjectIds.push(env.backingProjectId);
        }
        delete state.scopePluginTabs[workspaceScopeKey("environment", env.id)];
        delete state.scopeTabOrders[workspaceScopeKey("environment", env.id)];
      }
      state.environments = state.environments.filter((env) => !legacyEnvIds.has(env.id));
      changed = true;
    }

    return changed;
  }

  for (const method of ["GET", "POST"] as const) {
    bb.http.route(method, WORKSPACE_HIERARCHY_ROUTE, async ({ req }) => {
      if (method === "GET") {
        const runGet = async (): Promise<Response> => {
          const state = await readWorkspaceHierarchy(bb);
          if (await ensureDefaultWorkspace(state)) {
            await bb.storage.kv.set(HIERARCHY_KV_KEY, state);
          }
          return Response.json(state);
        };
        const next = pendingWrite.then(runGet, runGet);
        pendingWrite = next;
        return await next;
      }

      const parsed = hierarchyActionSchema.safeParse(await req.json().catch(() => null));
      if (!parsed.success) {
        return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid hierarchy update" }, { status: 400 });
      }
      const action = parsed.data;

      const run = async (): Promise<Response> => {
        const state = await readWorkspaceHierarchy(bb);
        const warnings: string[] = [];
        await ensureDefaultWorkspace(state);

        if (action.action === "create_space") {
          const id = `spc_${randomUUID()}`;
          try {
            const backingProjectId = await createBackingProject(
              bb,
              id,
              spaceBackingName(action.name),
              action.hostId,
              action.rootPath,
            );
            state.spaces.push({ id, name: action.name, backingProjectId });
          } catch (cause) {
            return Response.json({ error: cause instanceof Error ? cause.message : String(cause) }, { status: 400 });
          }
        } else if (action.action === "rename_space") {
          const space = state.spaces.find((item) => item.id === action.spaceId);
          if (!space) return Response.json({ error: "Space not found" }, { status: 404 });
          space.name = action.name;
          await bb.sdk.projects.update({
            projectId: space.backingProjectId,
            name: spaceBackingName(action.name),
          }).catch((cause) => {
            warnings.push(`Could not rename space backing project: ${cause instanceof Error ? cause.message : String(cause)}`);
          });
          for (const env of environmentsForSpace(state, space.id)) {
            await bb.sdk.projects.update({
              projectId: env.backingProjectId,
              name: environmentBackingName(action.name, env.name),
            }).catch(() => {});
          }
        } else if (action.action === "delete_space") {
          const space = state.spaces.find((item) => item.id === action.spaceId);
          if (!space) return Response.json({ error: "Space not found" }, { status: 404 });
          if (space.isDefault) {
            return Response.json({ error: "The default workspace cannot be deleted" }, { status: 400 });
          }
          const envs = environmentsForSpace(state, space.id);
          const envIdSet = new Set(envs.map((env) => env.id));
          const fallbackSpace = defaultSpaceForHierarchy(state);
          for (const [projectId, assignedTargetId] of Object.entries(state.projectAssignments)) {
            if (assignedTargetId === space.id || envIdSet.has(assignedTargetId)) {
              if (fallbackSpace && fallbackSpace.id !== space.id) state.projectAssignments[projectId] = fallbackSpace.id;
              else delete state.projectAssignments[projectId];
            }
          }
          for (const env of envs) {
            await disposeBackingProject(bb, state, env.backingProjectId, action.threadDisposal, warnings);
            delete state.scopePluginTabs[workspaceScopeKey("environment", env.id)];
            delete state.scopeTabOrders[workspaceScopeKey("environment", env.id)];
          }
          await disposeBackingProject(bb, state, space.backingProjectId, action.threadDisposal, warnings);
          delete state.scopePluginTabs[workspaceScopeKey("space", space.id)];
          delete state.scopeTabOrders[workspaceScopeKey("space", space.id)];
          delete state.disabledSpacePlugins[space.id];
          delete state.disabledSpaceBuiltInTabs[space.id];
          state.environments = state.environments.filter((env) => env.spaceId !== space.id);
          state.spaces = state.spaces.filter((item) => item.id !== space.id);
          if (fallbackSpace && fallbackSpace.id !== space.id) {
            await syncScopeIds(bb, state, [], [fallbackSpace.id], warnings);
          }
        } else if (action.action === "reorder_space") {
          state.spaces = reorderList(state.spaces, action.spaceId, action.targetSpaceId, Boolean(action.after));
        } else if (action.action === "create_environment") {
          const space = state.spaces.find((item) => item.id === action.spaceId);
          if (!space) return Response.json({ error: "Space not found" }, { status: 404 });
          const id = `wenv_${randomUUID()}`;
          try {
            const backingProjectId = await createBackingProject(
              bb,
              id,
              environmentBackingName(space.name, action.name),
              action.hostId,
              action.rootPath,
            );
            state.environments.push({ id, spaceId: space.id, name: action.name, backingProjectId });
          } catch (cause) {
            return Response.json({ error: cause instanceof Error ? cause.message : String(cause) }, { status: 400 });
          }
        } else if (action.action === "rename_environment") {
          const env = state.environments.find((item) => item.id === action.environmentId);
          if (!env) return Response.json({ error: "Environment not found" }, { status: 404 });
          const space = state.spaces.find((item) => item.id === env.spaceId);
          env.name = action.name;
          await bb.sdk.projects.update({
            projectId: env.backingProjectId,
            name: environmentBackingName(space?.name ?? "Space", action.name),
          }).catch((cause) => {
            warnings.push(`Could not rename environment backing project: ${cause instanceof Error ? cause.message : String(cause)}`);
          });
        } else if (action.action === "delete_environment") {
          const env = state.environments.find((item) => item.id === action.environmentId);
          if (!env) return Response.json({ error: "Environment not found" }, { status: 404 });
          if (env.isDefault) {
            return Response.json({ error: "The default environment cannot be deleted" }, { status: 400 });
          }
          const fallbackSpace = defaultSpaceForHierarchy(state);
          for (const [projectId, assignedEnvId] of Object.entries(state.projectAssignments)) {
            if (assignedEnvId === env.id) {
              if (fallbackSpace) state.projectAssignments[projectId] = fallbackSpace.id;
              else delete state.projectAssignments[projectId];
            }
          }
          await disposeBackingProject(bb, state, env.backingProjectId, action.threadDisposal, warnings);
          delete state.scopePluginTabs[workspaceScopeKey("environment", env.id)];
          delete state.scopeTabOrders[workspaceScopeKey("environment", env.id)];
          state.environments = state.environments.filter((item) => item.id !== env.id);
          const affectedSpaces = fallbackSpace ? [env.spaceId, fallbackSpace.id] : [env.spaceId];
          await syncScopeIds(bb, state, [], affectedSpaces, warnings);
        } else if (action.action === "reorder_environment") {
          const source = state.environments.find((item) => item.id === action.environmentId);
          const target = state.environments.find((item) => item.id === action.targetEnvironmentId);
          if (!source || !target || source.spaceId !== target.spaceId) {
            return Response.json({ error: "Environments must belong to the same space" }, { status: 400 });
          }
          state.environments = reorderList(state.environments, action.environmentId, action.targetEnvironmentId, Boolean(action.after));
        } else if (action.action === "assign_project") {
          if (isBackingProjectId(state, action.projectId)) {
            return Response.json({ error: "Cannot assign a space or environment scope project" }, { status: 400 });
          }
          if (action.environmentId && action.spaceId) {
            return Response.json({ error: "Specify either spaceId or environmentId, not both" }, { status: 400 });
          }
          let resolvedTargetId: string | null = null;
          if (action.environmentId) {
            const targetEnv = state.environments.find((item) => item.id === action.environmentId);
            if (!targetEnv) return Response.json({ error: "Environment not found" }, { status: 404 });
            resolvedTargetId = targetEnv.id;
          } else if (action.spaceId) {
            const targetSpace = state.spaces.find((item) => item.id === action.spaceId);
            if (!targetSpace) return Response.json({ error: "Space not found" }, { status: 404 });
            resolvedTargetId = targetSpace.id;
          } else {
            resolvedTargetId = defaultSpaceForHierarchy(state)?.id ?? null;
          }
          try {
            await bb.sdk.projects.get({ projectId: action.projectId });
          } catch {
            return Response.json({ error: "Project not available" }, { status: 404 });
          }
          const prevTargetId = state.projectAssignments[action.projectId];

          if (resolvedTargetId === null) delete state.projectAssignments[action.projectId];
          else state.projectAssignments[action.projectId] = resolvedTargetId;

          const affectedEnvs: string[] = [];
          const affectedSpaces: string[] = [];
          const recordAffected = (targetId: string | null | undefined) => {
            if (!targetId) return;
            const env = state.environments.find((item) => item.id === targetId);
            if (env) {
              affectedEnvs.push(env.id);
              affectedSpaces.push(env.spaceId);
              return;
            }
            const space = state.spaces.find((item) => item.id === targetId);
            if (space) {
              affectedSpaces.push(space.id);
            }
          };
          recordAffected(prevTargetId);
          recordAffected(resolvedTargetId);
          await syncScopeIds(bb, state, affectedEnvs, affectedSpaces, warnings);
        } else if (action.action === "sync_folders") {
          const envIds = action.environmentId
            ? [action.environmentId]
            : action.spaceId
              ? environmentsForSpace(state, action.spaceId).map((env) => env.id)
              : state.environments.map((env) => env.id);
          const spaceIds = action.spaceId
            ? [action.spaceId]
            : action.environmentId
              ? []
              : state.spaces.map((space) => space.id);
          await syncScopeIds(bb, state, envIds, spaceIds, warnings);
        } else if (action.action === "set_scope_plugin_tabs") {
          if (action.scopeKind === "space" && !state.spaces.some((item) => item.id === action.scopeId)) {
            return Response.json({ error: "Space not found" }, { status: 404 });
          }
          if (action.scopeKind === "environment" && !state.environments.some((item) => item.id === action.scopeId)) {
            return Response.json({ error: "Environment not found" }, { status: 404 });
          }
          const uniqueKeys = Array.from(new Set(action.tabKeys));
          const key = workspaceScopeKey(action.scopeKind, action.scopeId);
          if (uniqueKeys.length === 0) {
            delete state.scopePluginTabs[key];
          } else {
            state.scopePluginTabs[key] = uniqueKeys;
          }
        } else if (action.action === "set_scope_tab_order") {
          if (action.scopeKind === "space" && !state.spaces.some((item) => item.id === action.scopeId)) {
            return Response.json({ error: "Space not found" }, { status: 404 });
          }
          if (action.scopeKind === "environment" && !state.environments.some((item) => item.id === action.scopeId)) {
            return Response.json({ error: "Environment not found" }, { status: 404 });
          }
          const uniqueOrder = Array.from(new Set(action.tabOrder));
          const key = workspaceScopeKey(action.scopeKind, action.scopeId);
          if (uniqueOrder.length === 0) {
            delete state.scopeTabOrders[key];
          } else {
            state.scopeTabOrders[key] = uniqueOrder;
          }
        } else if (action.action === "set_global_plugin_enabled") {
          // Deliberately preserve disabledSpacePlugins so re-enabling globally
          // keeps the plugin disabled in spaces where it was explicitly turned off.
          if (action.enabled) {
            if (!state.enabledPlugins.includes(action.pluginId)) {
              state.enabledPlugins.push(action.pluginId);
            }
          } else {
            state.enabledPlugins = state.enabledPlugins.filter((id) => id !== action.pluginId);
          }
        } else if (action.action === "set_space_plugin_enabled") {
          if (!state.spaces.some((item) => item.id === action.spaceId)) {
            return Response.json({ error: "Space not found" }, { status: 404 });
          }
          const current = state.disabledSpacePlugins[action.spaceId] ?? [];
          if (action.enabled) {
            const next = current.filter((id) => id !== action.pluginId);
            if (next.length === 0) delete state.disabledSpacePlugins[action.spaceId];
            else state.disabledSpacePlugins[action.spaceId] = next;
          } else if (!current.includes(action.pluginId)) {
            state.disabledSpacePlugins[action.spaceId] = [...current, action.pluginId];
          }
        } else if (action.action === "set_global_builtin_tab_enabled") {
          // Deliberately preserve disabledSpaceBuiltInTabs so re-enabling globally
          // keeps the tab disabled in spaces where it was explicitly turned off.
          if (action.enabled) {
            state.disabledBuiltInTabs = state.disabledBuiltInTabs.filter((tab) => tab !== action.tab);
          } else if (!state.disabledBuiltInTabs.includes(action.tab)) {
            state.disabledBuiltInTabs.push(action.tab);
          }
        } else if (action.action === "set_space_builtin_tab_enabled") {
          if (!state.spaces.some((item) => item.id === action.spaceId)) {
            return Response.json({ error: "Space not found" }, { status: 404 });
          }
          const current = state.disabledSpaceBuiltInTabs[action.spaceId] ?? [];
          if (action.enabled) {
            const next = current.filter((tab) => tab !== action.tab);
            if (next.length === 0) delete state.disabledSpaceBuiltInTabs[action.spaceId];
            else state.disabledSpaceBuiltInTabs[action.spaceId] = next;
          } else if (!current.includes(action.tab)) {
            state.disabledSpaceBuiltInTabs[action.spaceId] = [...current, action.tab];
          }
        }

        await bb.storage.kv.set(HIERARCHY_KV_KEY, state);
        bb.realtime.publish(WORKSPACE_HIERARCHY_CHANGED, { updatedAt: Date.now() });
        return Response.json(warnings.length > 0 ? { ...state, syncWarnings: warnings } : state);
      };

      const next = pendingWrite.then(run, run);
      pendingWrite = next;
      return await next;
    });
  }
}
