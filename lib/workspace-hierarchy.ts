import { z } from "zod";
import {
  PLUGIN_ID_REGEX,
  workspaceExtensionScopeSchema,
  workspacePluginTabKeySchema,
  workspaceScopeKey,
  type WorkspaceExtensionScope,
  type WorkspacePluginStateSnapshot,
} from "./workspace-extensions";

export const WORKSPACE_HIERARCHY_ROUTE = "/workspace-hierarchy";
export const WORKSPACE_HIERARCHY_CHANGED = "workspace-hierarchy-changed";
export const DEFAULT_SPACE_NAME = "Other Projects";
export const DEFAULT_ENVIRONMENT_NAME = "Projects";

export const spaceIdSchema = z.string().regex(/^spc_[a-zA-Z0-9_-]{1,100}$/);
export const environmentIdSchema = z.string().regex(/^wenv_[a-zA-Z0-9_-]{1,100}$/);
export const projectAssignmentTargetSchema = z.union([environmentIdSchema, spaceIdSchema]);
export const projectIdSchema = z.string().regex(/^proj_[a-zA-Z0-9_-]{1,100}$/);
export const pluginIdSchema = z.string().regex(PLUGIN_ID_REGEX, "Invalid plugin id");
export const TOGGLEABLE_BUILT_IN_TABS = ["files", "git", "ai-usage"] as const;
export type ToggleableBuiltInTab = (typeof TOGGLEABLE_BUILT_IN_TABS)[number];
export const toggleableBuiltInTabSchema = z.enum(TOGGLEABLE_BUILT_IN_TABS);
export const BUILT_IN_TAB_ORDER_KEYS = ["threads", "files", "git", "ai-usage", "settings"] as const;
export type BuiltInTabOrderKey = (typeof BUILT_IN_TAB_ORDER_KEYS)[number];
export const workspaceTabOrderKeySchema = z.union([
  z.enum(BUILT_IN_TAB_ORDER_KEYS),
  workspacePluginTabKeySchema,
]);
export type WorkspaceTabOrderKey = z.infer<typeof workspaceTabOrderKeySchema>;
export const scopeNameSchema = z.string().trim().min(1, "Name is required").max(160);
export const threadDisposalSchema = z.enum(["archive", "delete"]);

export const workspaceSpaceSchema = z.object({
  id: spaceIdSchema,
  name: scopeNameSchema,
  backingProjectId: projectIdSchema,
  isDefault: z.boolean().optional(),
});

export const workspaceEnvironmentSchema = z.object({
  id: environmentIdSchema,
  spaceId: spaceIdSchema,
  name: scopeNameSchema,
  backingProjectId: projectIdSchema,
  isDefault: z.boolean().optional(),
});

export const workspaceHierarchySchema = z.object({
  spaces: z.array(workspaceSpaceSchema).default([]),
  environments: z.array(workspaceEnvironmentSchema).default([]),
  projectAssignments: z.record(projectIdSchema, projectAssignmentTargetSchema).default({}),
  archivedBackingProjectIds: z.array(projectIdSchema).default([]),
  scopePluginTabs: z.record(z.string(), z.array(workspacePluginTabKeySchema)).default({}),
  scopeTabOrders: z.record(z.string(), z.array(workspaceTabOrderKeySchema)).default({}),
  enabledPlugins: z.array(pluginIdSchema).default([]),
  disabledSpacePlugins: z.record(spaceIdSchema, z.array(pluginIdSchema)).default({}),
  disabledBuiltInTabs: z.array(toggleableBuiltInTabSchema).default([]),
  disabledSpaceBuiltInTabs: z.record(spaceIdSchema, z.array(toggleableBuiltInTabSchema)).default({}),
});

export const workspaceHierarchyResponseSchema = workspaceHierarchySchema.extend({
  syncWarnings: z.array(z.string()).optional(),
});

export const hierarchyActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create_space"),
    name: scopeNameSchema,
    hostId: z.string().trim().min(1).max(200).optional(),
    rootPath: z.string().trim().max(4096).optional(),
  }),
  z.object({
    action: z.literal("rename_space"),
    spaceId: spaceIdSchema,
    name: scopeNameSchema,
  }),
  z.object({
    action: z.literal("delete_space"),
    spaceId: spaceIdSchema,
    threadDisposal: threadDisposalSchema.default("archive"),
  }),
  z.object({
    action: z.literal("reorder_space"),
    spaceId: spaceIdSchema,
    targetSpaceId: spaceIdSchema,
    after: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("create_environment"),
    spaceId: spaceIdSchema,
    name: scopeNameSchema,
    hostId: z.string().trim().min(1).max(200).optional(),
    rootPath: z.string().trim().max(4096).optional(),
  }),
  z.object({
    action: z.literal("rename_environment"),
    environmentId: environmentIdSchema,
    name: scopeNameSchema,
  }),
  z.object({
    action: z.literal("delete_environment"),
    environmentId: environmentIdSchema,
    threadDisposal: threadDisposalSchema.default("archive"),
  }),
  z.object({
    action: z.literal("reorder_environment"),
    environmentId: environmentIdSchema,
    targetEnvironmentId: environmentIdSchema,
    after: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("assign_project"),
    projectId: projectIdSchema,
    environmentId: environmentIdSchema.nullable().optional(),
    spaceId: spaceIdSchema.nullable().optional(),
  }),
  z.object({
    action: z.literal("sync_folders"),
    spaceId: spaceIdSchema.optional(),
    environmentId: environmentIdSchema.optional(),
  }),
  z.object({
    action: z.literal("set_scope_plugin_tabs"),
    scopeKind: workspaceExtensionScopeSchema,
    scopeId: z.string().regex(/^(spc|wenv|proj)_[a-zA-Z0-9_-]{1,100}$/),
    tabKeys: z.array(workspacePluginTabKeySchema).max(50),
  }),
  z.object({
    action: z.literal("set_scope_tab_order"),
    scopeKind: workspaceExtensionScopeSchema,
    scopeId: z.string().regex(/^(spc|wenv|proj)_[a-zA-Z0-9_-]{1,100}$/),
    tabOrder: z.array(workspaceTabOrderKeySchema).max(100),
  }),
  z.object({
    action: z.literal("set_global_plugin_enabled"),
    pluginId: pluginIdSchema,
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("set_space_plugin_enabled"),
    spaceId: spaceIdSchema,
    pluginId: pluginIdSchema,
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("set_global_builtin_tab_enabled"),
    tab: toggleableBuiltInTabSchema,
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("set_space_builtin_tab_enabled"),
    spaceId: spaceIdSchema,
    tab: toggleableBuiltInTabSchema,
    enabled: z.boolean(),
  }),
]);

export type WorkspaceSpace = z.infer<typeof workspaceSpaceSchema>;
export type WorkspaceEnvironment = z.infer<typeof workspaceEnvironmentSchema>;
export type WorkspaceHierarchy = z.infer<typeof workspaceHierarchySchema>;
export type WorkspaceHierarchyResponse = z.infer<typeof workspaceHierarchyResponseSchema>;
export type HierarchyAction = z.infer<typeof hierarchyActionSchema>;
export type ThreadDisposal = z.infer<typeof threadDisposalSchema>;

export const EMPTY_WORKSPACE_HIERARCHY: WorkspaceHierarchy = {
  spaces: [],
  environments: [],
  projectAssignments: {},
  archivedBackingProjectIds: [],
  scopePluginTabs: {},
  scopeTabOrders: {},
  enabledPlugins: [],
  disabledSpacePlugins: {},
  disabledBuiltInTabs: [],
  disabledSpaceBuiltInTabs: {},
};

export function pluginTabsForScope(
  hierarchy: WorkspaceHierarchy,
  scopeKind: WorkspaceExtensionScope,
  scopeId: string,
): string[] {
  return hierarchy.scopePluginTabs[workspaceScopeKey(scopeKind, scopeId)] ?? [];
}

export function tabOrderForScope(
  hierarchy: WorkspaceHierarchy,
  scopeKind: WorkspaceExtensionScope,
  scopeId: string,
): WorkspaceTabOrderKey[] {
  return hierarchy.scopeTabOrders[workspaceScopeKey(scopeKind, scopeId)] ?? [];
}

export function sortTabsByOrder<T extends { key: string }>(
  tabs: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0) return [...tabs];
  const orderIndex = new Map<string, number>();
  savedOrder.forEach((key, index) => {
    if (!orderIndex.has(key)) orderIndex.set(key, index);
  });
  return [...tabs].sort((a, b) => {
    const ai = orderIndex.get(a.key);
    const bi = orderIndex.get(b.key);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return 0;
  });
}

export function isGlobalPluginEnabled(
  hierarchy: WorkspaceHierarchy,
  pluginId: string,
): boolean {
  return hierarchy.enabledPlugins.includes(pluginId);
}

export function isSpacePluginDisabledOverride(
  hierarchy: WorkspaceHierarchy,
  spaceId: string,
  pluginId: string,
): boolean {
  return (hierarchy.disabledSpacePlugins[spaceId] ?? []).includes(pluginId);
}

export function isSpacePluginEnabled(
  hierarchy: WorkspaceHierarchy,
  spaceId: string,
  pluginId: string,
): boolean {
  return isGlobalPluginEnabled(hierarchy, pluginId) && !isSpacePluginDisabledOverride(hierarchy, spaceId, pluginId);
}

export function isGlobalBuiltInTabEnabled(
  hierarchy: WorkspaceHierarchy,
  tab: ToggleableBuiltInTab,
): boolean {
  return !hierarchy.disabledBuiltInTabs.includes(tab);
}

export function isSpaceBuiltInTabDisabledOverride(
  hierarchy: WorkspaceHierarchy,
  spaceId: string,
  tab: ToggleableBuiltInTab,
): boolean {
  return (hierarchy.disabledSpaceBuiltInTabs[spaceId] ?? []).includes(tab);
}

export function isSpaceBuiltInTabEnabled(
  hierarchy: WorkspaceHierarchy,
  spaceId: string,
  tab: ToggleableBuiltInTab,
): boolean {
  return isGlobalBuiltInTabEnabled(hierarchy, tab) && !isSpaceBuiltInTabDisabledOverride(hierarchy, spaceId, tab);
}

export function workspacePluginStateFromHierarchy(
  hierarchy: WorkspaceHierarchy,
  loaded = true,
): WorkspacePluginStateSnapshot {
  const envSpaceById = new Map(hierarchy.environments.map((env) => [env.id, env.spaceId]));
  const spaceIds = new Set(hierarchy.spaces.map((space) => space.id));
  const projectSpaceIds: Record<string, string> = {};
  for (const space of hierarchy.spaces) {
    projectSpaceIds[space.backingProjectId] = space.id;
  }
  for (const env of hierarchy.environments) {
    projectSpaceIds[env.backingProjectId] = env.spaceId;
  }
  for (const [projectId, targetId] of Object.entries(hierarchy.projectAssignments)) {
    const spaceId = envSpaceById.get(targetId) ?? (spaceIds.has(targetId) ? targetId : undefined);
    if (spaceId) projectSpaceIds[projectId] = spaceId;
  }
  const disabledSpacePlugins: Record<string, readonly string[]> = {};
  for (const [spaceId, pluginIds] of Object.entries(hierarchy.disabledSpacePlugins)) {
    if (pluginIds.length > 0) disabledSpacePlugins[spaceId] = [...pluginIds];
  }
  return {
    loaded,
    enabledPlugins: [...hierarchy.enabledPlugins],
    disabledSpacePlugins,
    projectSpaceIds,
    defaultSpaceId: defaultSpaceForHierarchy(hierarchy)?.id ?? null,
  };
}

export function backingProjectIds(hierarchy: WorkspaceHierarchy): Set<string> {
  const ids = new Set<string>(hierarchy.archivedBackingProjectIds);
  for (const space of hierarchy.spaces) ids.add(space.backingProjectId);
  for (const env of hierarchy.environments) ids.add(env.backingProjectId);
  return ids;
}

export function isBackingProjectId(hierarchy: WorkspaceHierarchy, projectId: string): boolean {
  return backingProjectIds(hierarchy).has(projectId);
}

export function environmentsForSpace(hierarchy: WorkspaceHierarchy, spaceId: string): WorkspaceEnvironment[] {
  return hierarchy.environments.filter((env) => env.spaceId === spaceId);
}

export function defaultSpaceForHierarchy(hierarchy: WorkspaceHierarchy): WorkspaceSpace | undefined {
  return hierarchy.spaces.find((space) => space.isDefault === true);
}

export function defaultEnvironmentForHierarchy(hierarchy: WorkspaceHierarchy): WorkspaceEnvironment | undefined {
  return hierarchy.environments.find((env) => env.isDefault === true);
}

export type ProjectAssignment =
  | { kind: "environment"; environmentId: string; spaceId: string }
  | { kind: "space"; spaceId: string };

export function effectiveAssignmentForProject(
  hierarchy: WorkspaceHierarchy,
  projectId: string,
): ProjectAssignment | null {
  const assigned = hierarchy.projectAssignments[projectId];
  if (assigned) {
    const env = hierarchy.environments.find((item) => item.id === assigned);
    if (env) {
      return { kind: "environment", environmentId: env.id, spaceId: env.spaceId };
    }
    const space = hierarchy.spaces.find((item) => item.id === assigned);
    if (space) {
      return { kind: "space", spaceId: space.id };
    }
  }
  const defaultSpace = defaultSpaceForHierarchy(hierarchy);
  if (defaultSpace) {
    return { kind: "space", spaceId: defaultSpace.id };
  }
  return null;
}

export function effectiveEnvironmentIdForProject(
  hierarchy: WorkspaceHierarchy,
  projectId: string,
): string | null {
  const assignment = effectiveAssignmentForProject(hierarchy, projectId);
  return assignment?.kind === "environment" ? assignment.environmentId : null;
}

export function effectiveSpaceIdForProject(
  hierarchy: WorkspaceHierarchy,
  projectId: string,
): string | null {
  return effectiveAssignmentForProject(hierarchy, projectId)?.spaceId ?? null;
}

export function directProjectIdsForSpace(hierarchy: WorkspaceHierarchy, spaceId: string): string[] {
  return Object.entries(hierarchy.projectAssignments)
    .filter(([, targetId]) => targetId === spaceId)
    .map(([projectId]) => projectId);
}

export function projectIdsForEnvironment(hierarchy: WorkspaceHierarchy, environmentId: string): string[] {
  return Object.entries(hierarchy.projectAssignments)
    .filter(([, assignedEnvId]) => assignedEnvId === environmentId)
    .map(([projectId]) => projectId);
}

export function projectIdsForSpace(hierarchy: WorkspaceHierarchy, spaceId: string): string[] {
  const envIds = new Set(environmentsForSpace(hierarchy, spaceId).map((env) => env.id));
  return Object.entries(hierarchy.projectAssignments)
    .filter(([, assignedTargetId]) => assignedTargetId === spaceId || envIds.has(assignedTargetId))
    .map(([projectId]) => projectId);
}

export function findScopeByBackingProjectId(
  hierarchy: WorkspaceHierarchy,
  projectId: string,
):
  | { kind: "space"; space: WorkspaceSpace }
  | { kind: "environment"; environment: WorkspaceEnvironment; space: WorkspaceSpace | undefined }
  | null {
  const space = hierarchy.spaces.find((item) => item.backingProjectId === projectId);
  if (space !== undefined) return { kind: "space", space };
  const environment = hierarchy.environments.find((item) => item.backingProjectId === projectId);
  if (environment !== undefined) {
    return {
      kind: "environment",
      environment,
      space: hierarchy.spaces.find((item) => item.id === environment.spaceId),
    };
  }
  return null;
}

export function spaceBackingName(name: string): string {
  return `[Space] ${name}`;
}

export function environmentBackingName(spaceName: string, envName: string): string {
  return `[Env] ${spaceName} / ${envName}`;
}
