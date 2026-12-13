import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const bbId = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);
export const defaultThreadBadgeColors = {
  orchestrator: "#233c73",
  team: "#245a46",
  agent: "#694983",
};
export const threadBadgeColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i);
const badgeColor = threadBadgeColorSchema.optional();
const globalScope = z.literal("global").optional();
export type AgentScope = "project" | "global";
const catalogContext = z.object({ projectId: bbId.optional() });
const mutationContext = catalogContext.extend({ scope: z.enum(["project", "global"]).optional() });

const execution = z.object({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  reasoningLevel: z.string().max(128),
  serviceTier: z.string().min(1).max(128).optional(),
});

export const agentRoleSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(4000),
  execution,
  badgeColor,
});

export const agentTeamSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  orchestrator: agentRoleSchema,
  workers: z.array(agentRoleSchema).min(1).max(8),
  badgeColor,
  scope: globalScope,
}).refine(({ orchestrator, workers }) => {
  const roles = [orchestrator, ...workers];
  return new Set(roles.map(({ id }) => id)).size === roles.length
    && new Set(roles.map(({ name }) => name.toLowerCase())).size === roles.length;
}, { message: "Each role must have a unique name and ID." });

export const agentPromptSchema = z.string().trim().min(1).max(24000);
export type AgentRole = z.infer<typeof agentRoleSchema>;
export type AgentTeam = z.infer<typeof agentTeamSchema>;
export const coordinatorRoleSchema = agentRoleSchema.extend({ scope: globalScope });
export const mainOrchestratorSchema = coordinatorRoleSchema.extend({
  teamIds: z.array(z.uuid()).min(1).refine((ids) => new Set(ids).size === ids.length, "Choose each team once."),
});
export type MainOrchestrator = z.infer<typeof mainOrchestratorSchema>;

export const teamBindingSchema = z.object({
  projectId: bbId,
  threadId: bbId.optional(),
  team: agentTeamSchema,
  signature: z.string().regex(/^[a-f0-9]{64}$/),
});
export type TeamBinding = z.infer<typeof teamBindingSchema>;
export const orchestratorBindingSchema = teamBindingSchema.omit({ team: true }).extend({ orchestrator: coordinatorRoleSchema });
export type OrchestratorBinding = z.infer<typeof orchestratorBindingSchema>;
const threadContext = z.object({ projectId: bbId, threadId: bbId });
export const teamChatPageSchema = z.object({
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(40).optional(),
});
const teamChatMessageSchema = z.object({
  id: z.number().int().positive(),
  author: z.string(),
  kind: z.enum(["task", "message", "result", "error"]),
  text: z.string(),
  threadId: bbId,
  recipient: z.string().nullable(),
  time: z.string(),
});
export type TeamChatMessage = z.infer<typeof teamChatMessageSchema>;
export const teamChatTag = (projectId: string) => `workspace-team-chat:${projectId}`;
const bindingSummary = z.object({ id: z.uuid(), name: z.string(), kind: z.literal("orchestrator").optional() }).nullable();
export type ThreadAgentSummary = z.infer<typeof bindingSummary>;

const threadBadges = z.object({
  topic: z.string().optional(),
  profile: z.object({ kind: z.enum(["orchestrator", "team"]), name: z.string(), detail: z.string(), color: badgeColor }).optional(),
  agent: z.object({
    name: z.string(),
    team: z.string(),
    role: z.enum(["Team lead", "Worker"]),
    model: z.string().nullable(),
    color: badgeColor,
  }).optional(),
}).nullable();
export type ThreadBadges = z.infer<typeof threadBadges>;
export const threadBadgesTag = (threadId: string) => `workspace-thread-badges:${threadId}`;
export const threadBadgeColorsTag = "workspace-thread-badge-colors";
export const threadModelTag = (threadId: string) => `workspace-thread-model:${threadId}`;

export const agentTeamRpc = defineRpcContract({
  agent_team_chat: {
    input: threadContext.extend(teamChatPageSchema.shape),
    output: z.object({
      name: z.string(),
      teamId: z.uuid(),
      threadId: bbId,
      messages: z.array(teamChatMessageSchema),
      nextBefore: z.number().int().positive().nullable(),
    }).nullable(),
    tags: ({ projectId, threadId }) => [teamChatTag(projectId), threadBadgesTag(threadId)],
  },
  agent_teams_list: {
    input: catalogContext,
    output: z.array(agentTeamSchema),
  },
  agent_teams_save: {
    input: mutationContext.extend({ team: agentTeamSchema }),
    output: agentTeamSchema,
  },
  agent_teams_delete: {
    input: mutationContext.extend({ teamId: z.uuid() }),
    output: z.null(),
  },
  agent_orchestrators_list: {
    input: catalogContext,
    output: z.array(mainOrchestratorSchema),
  },
  agent_orchestrators_save: {
    input: mutationContext.extend({ orchestrator: mainOrchestratorSchema }),
    output: mainOrchestratorSchema,
  },
  agent_orchestrators_delete: {
    input: mutationContext.extend({ orchestratorId: z.uuid() }),
    output: z.null(),
  },
  agent_orchestrator_prepare: {
    input: z.object({ projectId: bbId, orchestratorId: z.uuid() }),
    output: orchestratorBindingSchema,
  },
  agent_thread_prepare: {
    input: z.object({ projectId: bbId, teamId: z.uuid() }),
    output: teamBindingSchema,
  },
  agent_thread_get: {
    input: threadContext,
    output: bindingSummary,
  },
  agent_thread_badges: {
    input: z.object({ keys: z.array(bbId) }),
    output: z.record(bbId, threadBadges),
    keyTags: (key: string) => [threadBadgesTag(key), threadBadgeColorsTag],
  },
  agent_thread_last_model: {
    input: threadContext,
    output: z.string().nullable(),
    tags: ({ threadId }) => [threadModelTag(threadId)],
  },
  agent_thread_set: {
    input: z.union([threadContext.extend({ teamId: z.uuid().nullable() }), threadContext.extend({ orchestratorId: z.uuid() })]),
    output: bindingSummary,
  },
});
