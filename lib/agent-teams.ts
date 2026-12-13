import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  agentPromptSchema, coordinatorRoleSchema, agentTeamRpc, agentTeamSchema, mainOrchestratorSchema, teamChatPageSchema,
  orchestratorBindingSchema, teamBindingSchema, threadBadgeColorSchema, threadBadgeColorsTag, threadBadgesTag, threadModelTag,
  type AgentRole, type AgentTeam, type OrchestratorBinding, type TeamBinding, type ThreadBadges,
} from "./agent-team-contract";
import { createTeamChat, type TeamChatRoom } from "./team-chat";

const delegateTool = "project_workspace_delegate";
const resultTool = "project_workspace_assignment_result";
const listTeamsTool = "project_workspace_available_teams";
const delegateTeamTool = "project_workspace_delegate_team";
const teamResultTool = "project_workspace_complete_team_assignment";
const profileTool = "project_workspace_current_profile";
const chatReadTool = "project_workspace_read_team_chat";
const chatPostTool = "project_workspace_post_team_message";
const followUpTool = "project_workspace_follow_up_worker";
const teamLeadTools = [delegateTool, resultTool, chatReadTool, chatPostTool, followUpTool];
const workerTools = [chatReadTool, chatPostTool];
const threadIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);
const teamChatInstructions = [
  `Use ${chatPostTool} to share your plan, decisions, or progress with this team. Post a short plan before launching workers. Include the relevant shared context and acceptance criteria in each assignment.`,
  `Use ${chatReadTool} to read the shared discussion when useful. Assignments and final worker outcomes appear in the shared discussion automatically. Posts do not interrupt workers.`,
  `For a clarification, correction, or recheck, call ${followUpTool} with the existing worker thread ID. Use a new assignment for independent work.`,
].join("\n");
const noProfileInstructions = "Project Workspace is set to No profile. Handle the request directly unless the user asks for delegation.";
const switchableProfileInstructions = [
  `Before handling each new request, call ${profileTool} to read the current Project Workspace agent profile.`,
  "Follow the role and delegation instructions it returns for this request. A profile previously used in this conversation may have been changed or cleared.",
  "When the current profile is No profile, handle the request directly unless the user asks for delegation.",
].join("\n");
const projectTeamPrefix = "agent-teams:";
const teamPrefix = (projectId: string) => `${projectTeamPrefix}${projectId}:`;
const globalTeamPrefix = "agent-teams-global:";
const globalOrchestratorPrefix = "agent-orchestrators-global:";
const projectOrchestratorPrefix = "agent-orchestrators:";
const orchestratorPrefix = (projectId: string) => `${projectOrchestratorPrefix}${projectId}:`;
const chatKey = (threadId: string) => `agent-chat:${threadId}`;
const teamResultKey = (threadId: string) => `agent-team-result:${threadId}`;

const chatSchema = z.object({ projectId: z.string(), team: agentTeamSchema });
const launchSchema = z.object({
  launchId: z.uuid(),
  instructions: z.string(),
});
const launchMetadataSchema = z.object({ agentTeamLaunch: launchSchema });
const bindingMetadataSchema = z.object({ agentTeam: teamBindingSchema });
const orchestratorMetadataSchema = z.object({ agentOrchestrator: orchestratorBindingSchema });
const signingKeyName = "agent-team-signing-key";
const noAgentTools = { tools: [], skills: [] };
// Leave space under BB's 32,768-character limit even when JSON expands escaped characters.
const rolePreviewLimit = 350;
const teamSelectionInstructions = "The user selected a Project Workspace team for this thread. Treat that selection as an explicit request to use its subagents.";
const requiredDelegationInstructions = [
  "For every new user request, including short questions and small changes, successfully delegate at least one concrete part of the request before doing the work yourself or giving a final answer.",
  "The selected profile is the user's standing request to delegate. Start assignments without seeking additional confirmation to use the team. This rule takes precedence over the instructions configured for the profile.",
  "Use the assignment's result in your final answer. For a follow-up that changes the work, involve the assigned team in the update or start a new assignment. Assignment notifications continue existing work and do not by themselves require new delegation.",
  "If delegation fails, try another suitable configured role or team if available. If delegation is still blocked, tell the user why and leave the request pending.",
].join("\n");
const teamDelegationInstructions = [
  requiredDelegationInstructions,
  `Use ${delegateTool} to assign the work to at least one worker from the selected team. For a task received from a team coordinator, delegate to a worker before recording the team's result.`,
].join("\n");
const assignmentCompletionInstructions = [
  "BB automatically sends the result when an assignment finishes and reports blockers. Rely on these notifications for pending assignments. When there is no other work to do, tell the user what is pending and end the turn.",
  `Use ${resultTool} with the returned thread ID only when you need to retrieve a result separately. When notifications arrive, continue the task and synthesize the outcome for the user.`,
].join("\n");

const identitySchema = z.object({ id: z.uuid(), name: z.string() });
const assignmentSchema = z.object({
  team: identitySchema,
  member: identitySchema,
  role: z.enum(["Team lead", "Worker"]).optional(),
  model: z.string().optional(),
  color: threadBadgeColorSchema.optional(),
  coordinator: identitySchema.optional(),
});
const assignmentMetadataSchema = z.object({
  usageAssignment: assignmentSchema,
  usageSignature: z.string().regex(/^[a-f0-9]{64}$/),
});
export type UsageAssignment = Omit<z.infer<typeof assignmentSchema>, "member"> & {
  member: z.infer<typeof identitySchema> | null;
};

function instructionsPreview(instructions: string) {
  return instructions.length > rolePreviewLimit ? `${instructions.slice(0, rolePreviewLimit)}…` : instructions;
}

function assignmentEnvironment(parent: { environmentId: string | null }) {
  return parent.environmentId === null
    ? { type: "project-default" as const }
    : { type: "reuse" as const, environmentId: parent.environmentId };
}

function agentExecution(role: AgentRole) {
  const { providerId, model, reasoningLevel, serviceTier } = role.execution;
  return {
    providerId,
    model,
    ...(reasoningLevel !== "" ? { reasoningLevel } : {}),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    executionInputSources: {
      providerId: "explicit" as const,
      model: "explicit" as const,
      ...(reasoningLevel !== "" ? { reasoningLevel: "explicit" as const } : {}),
      ...(serviceTier === undefined ? {} : { serviceTier: "explicit" as const }),
    },
  };
}

function orchestratorInstructions(team: AgentTeam, delegated: boolean) {
  return [
    `You are the orchestrator for ${JSON.stringify(team.name)}.`,
    delegated ? "The team coordinator assigned this task to your Project Workspace team. Use your workers to carry out the assignment."
      : teamSelectionInstructions,
    teamDelegationInstructions,
    teamChatInstructions,
    assignmentCompletionInstructions,
    team.orchestrator.instructions,
    `Delegate through ${delegateTool} using the configured role IDs below. Give each worker a self-contained task and the context it needs. Workers receive their full role instructions.`,
    ...team.workers.map(({ id, name, instructions }) => JSON.stringify({
      id,
      name,
      responsibilities: instructionsPreview(instructions),
    })),
    "Your workers share the chat's workspace when it has one. Run independent assignments in parallel when useful. Run dependent tasks in order and avoid concurrent edits to the same files.",
    ...(delegated ? [
      `You own a team assignment from the team coordinator. When your workers finish and you have verified the outcome, call ${teamResultTool} with the final team report before ending your turn. Include relevant changes, evidence, and unresolved blockers. While awaiting workers, report progress as pending.`,
    ] : []),
  ].join("\n");
}

function mainOrchestratorInstructions(orchestrator: AgentRole) {
  return [
    `You are the Project Workspace team coordinator ${JSON.stringify(orchestrator.name)}. The user selected this profile and requests use of its configured teams.`,
    requiredDelegationInstructions,
    orchestrator.instructions,
    `Use ${listTeamsTool} to find the teams available to this profile. Call ${delegateTeamTool} for at least one available team. Send the team lead an assignment with the goal, context, constraints, and expected result. The lead manages its own workers.`,
    "Launch independent teams in parallel where useful. Coordinate teams that share a checkout, give them distinct files when editing in parallel, and pass a completed team's evidence to the next team when work depends on it.",
    assignmentCompletionInstructions,
    `Team leads can send progress updates while their workers are still running. Wait for the lead's final report, and use ${resultTool} with the returned team thread ID to verify the reported outcome before synthesizing results.`,
  ].join("\n");
}

export async function registerAgentTeams(bb: BbPluginApi) {
  const { kv } = bb.storage;
  const { projects, threads } = bb.sdk;
  const conversation = createTeamChat(bb);
  const dispatching = new Map<string, number>();
  const completing = new Set<string>();
  const savedKey = await kv.get<string>(signingKeyName);
  const key = Buffer.from(savedKey ?? randomBytes(32).toString("hex"), "hex");
  if (savedKey === undefined) await kv.set(signingKeyName, key.toString("hex"));

  function sign({ projectId, threadId, team }: Omit<TeamBinding, "signature">) {
    return createHmac("sha256", key).update(JSON.stringify([projectId, threadId ?? null, team])).digest();
  }

  function signOrchestrator({ projectId, threadId, orchestrator }: Omit<OrchestratorBinding, "signature">) {
    return createHmac("sha256", key).update(JSON.stringify(["main-orchestrator", projectId, threadId ?? null, orchestrator])).digest("hex");
  }

  function signAssignment(projectId: string, parentThreadId: string, assignment: z.infer<typeof assignmentSchema>) {
    return createHmac("sha256", key).update(JSON.stringify([
      "usage-assignment", projectId, parentThreadId, assignment,
    ])).digest();
  }

  function readAssignment(metadata: unknown, projectId: string, parentThreadId: string): UsageAssignment | null {
    const parsed = assignmentMetadataSchema.safeParse(metadata);
    if (!parsed.success) return null;
    const { usageAssignment, usageSignature } = parsed.data;
    const signature = signAssignment(projectId, parentThreadId, usageAssignment);
    return timingSafeEqual(signature, Buffer.from(usageSignature, "hex")) ? usageAssignment : null;
  }

  function isDelegatedTeam(metadata: unknown, projectId: string, parentThreadId: string | null, team: AgentTeam) {
    const assignment = parentThreadId === null ? null : readAssignment(metadata, projectId, parentThreadId);
    return assignment?.team.id === team.id && assignment.member?.id === team.orchestrator.id;
  }

  function readOrchestrator(value: unknown, projectId: string, threadId: string, allowLaunch: boolean) {
    const parsed = orchestratorBindingSchema.safeParse(value);
    if (!parsed.success || parsed.data.projectId !== projectId) return null;
    const { threadId: boundThreadId, orchestrator, signature } = parsed.data;
    if (boundThreadId === undefined ? !allowLaunch : boundThreadId !== threadId) return null;
    const expected = signOrchestrator(parsed.data);
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex")) ? orchestrator : null;
  }

  async function findProfile(
    projectId: string | undefined, id: string, projectPrefix: (id: string) => string, globalPrefix: string,
  ) {
    const local = projectId === undefined ? undefined : await kv.get(projectPrefix(projectId) + id);
    if (local !== undefined) return local;
    const global = await kv.get<object>(globalPrefix + id);
    return global === undefined ? undefined : { ...global, scope: "global" };
  }

  async function listProfiles<T extends { id: string; name: string }>(
    projectId: string | undefined, projectPrefix: (id: string) => string, globalPrefix: string, parse: (value: unknown) => T,
  ) {
    const read = async (prefix: string) => {
      const keys = await kv.list(prefix);
      const values = await Promise.all(keys.map((key) => kv.get<object>(key)));
      return values.filter((value) => value !== undefined);
    };
    const [global, local] = await Promise.all([read(globalPrefix), projectId === undefined ? [] : read(projectPrefix(projectId))]);
    const profiles = [...global.map((value) => parse({ ...value, scope: "global" })), ...local.map(parse)];
    return [...new Map(profiles.map((profile) => [profile.id, profile])).values()]
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async function findOrchestrator(projectId: string | undefined, id: string) {
    const saved = await findProfile(projectId, id, orchestratorPrefix, globalOrchestratorPrefix);
    return saved === undefined ? undefined : mainOrchestratorSchema.parse(saved);
  }

  async function loadOrchestrator(projectId: string | undefined, id: string) {
    const saved = await findOrchestrator(projectId, id);
    if (saved === undefined) throw new Error("This team coordinator no longer exists. Choose another profile.");
    return saved;
  }

  function orchestratorFromMetadata(metadata: unknown, threadId: string, projectId: string, allowLaunch: boolean) {
    const binding = orchestratorMetadataSchema.safeParse(metadata);
    return binding.success ? readOrchestrator(binding.data.agentOrchestrator, projectId, threadId, allowLaunch) : null;
  }

  function listOrchestrators(projectId?: string) {
    return listProfiles(projectId, orchestratorPrefix, globalOrchestratorPrefix, mainOrchestratorSchema.parse);
  }

  function readBinding(value: unknown, projectId: string, threadId: string) {
    const parsed = teamBindingSchema.safeParse(value);
    if (!parsed.success || parsed.data.projectId !== projectId ||
      (parsed.data.threadId !== undefined && parsed.data.threadId !== threadId)) return null;
    return timingSafeEqual(sign(parsed.data), Buffer.from(parsed.data.signature, "hex")) ? parsed.data.team : null;
  }

  async function findTeam(projectId: string | undefined, id: string) {
    const saved = await findProfile(projectId, id, teamPrefix, globalTeamPrefix);
    return saved === undefined ? undefined : agentTeamSchema.parse(saved);
  }

  async function loadTeam(projectId: string | undefined, id: string) {
    const saved = await findTeam(projectId, id);
    if (saved === undefined) throw new Error("This team no longer exists. Choose another team.");
    return saved;
  }

  async function teamFromMetadata(metadata: unknown, threadId: string, projectId: string, allowLaunch = true) {
    const binding = bindingMetadataSchema.safeParse(metadata).data?.agentTeam;
    if (allowLaunch || binding?.threadId === threadId) {
      const team = readBinding(binding, projectId, threadId);
      if (team !== null) return team;
    }
    if (!allowLaunch) return null;
    if (launchMetadataSchema.safeParse(metadata).success) {
      const legacy = chatSchema.safeParse(await kv.get(chatKey(threadId)));
      if (legacy.success && legacy.data.projectId === projectId) return legacy.data.team;
    }
    return null;
  }

  async function chatTeam(threadId: string, projectId: string, signal: AbortSignal) {
    return teamFromMetadata(await threads.getPluginMetadata({ threadId, signal }), threadId, projectId);
  }

  function listTeams(projectId?: string) {
    return listProfiles(projectId, teamPrefix, globalTeamPrefix, agentTeamSchema.parse);
  }

  type WorkspaceThread = Awaited<ReturnType<typeof threads.get>>;

  function leadRoom(threadId: string, projectId: string, team: AgentTeam): TeamChatRoom {
    return { projectId, leadId: threadId, teamId: team.id, name: team.name };
  }

  function workerMembership(thread: WorkspaceThread, metadata: unknown) {
    const { id, parentThreadId, projectId, originPluginId, originKind } = thread;
    if (!projectId || !parentThreadId || originPluginId !== bb.pluginId || originKind === "fork") return null;
    const assignment = readAssignment(metadata, projectId, parentThreadId);
    if (assignment?.role !== "Worker" || !assignment.member) return null;
    return {
      room: { projectId, leadId: parentThreadId, teamId: assignment.team.id, name: assignment.team.name },
      author: assignment.member.name,
      threadId: id,
      isLead: false,
    };
  }

  async function teamChatMember(threadId: string, projectId: string, signal?: AbortSignal) {
    const [thread, metadata] = await Promise.all([
      projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
    ]);
    if (thread.deletedAt !== null) return null;
    const worker = workerMembership(thread, metadata);
    if (worker) return worker;
    const team = await teamFromMetadata(metadata, threadId, projectId, thread.originPluginId === bb.pluginId && thread.originKind !== "fork");
    return team ? { room: leadRoom(threadId, projectId, team), author: team.orchestrator.name, threadId, isLead: true } : null;
  }

  async function dispatchWorker<T>(leadId: string, dispatch: () => Promise<T>) {
    dispatching.set(leadId, (dispatching.get(leadId) ?? 0) + 1);
    try {
      return await dispatch();
    } finally {
      const remaining = (dispatching.get(leadId) ?? 1) - 1;
      if (remaining > 0) dispatching.set(leadId, remaining);
      else dispatching.delete(leadId);
    }
  }

  async function projectThread(threadId: string, projectId: string, signal?: AbortSignal) {
    const thread = await threads.get({ threadId, signal });
    if (thread.projectId !== projectId) throw new Error("This thread does not belong to the project.");
    return thread;
  }

  async function boundOrchestrator(threadId: string, projectId: string, signal: AbortSignal) {
    const [thread, metadata] = await Promise.all([
      projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
    ]);
    const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
    return { thread, orchestrator: readOrchestrator(metadata.agentOrchestrator, projectId, threadId, allowLaunch) };
  }

  async function legacyAssignmentTopic(threadId: string, signal: AbortSignal) {
    const [event] = await threads.events.list({ threadId, types: ["client/turn/requested"], order: "asc", limit: 1, signal });
    if (event?.type !== "client/turn/requested" || event.data.target.kind !== "thread-start") return undefined;
    const task = event.data.input.find((part) => part.type === "text" && part.visibility !== "agent-only");
    if (task?.type !== "text") return undefined;
    const text = task.text.trim().replace(/\s+/gu, " ");
    const characters = Array.from(text);
    return characters.length > 100 ? characters.slice(0, 99).join("").trimEnd() + "…" : text || undefined;
  }

  async function describeThreadBadges(
    thread: Awaited<ReturnType<typeof threads.get>>,
    metadata: Awaited<ReturnType<typeof threads.getPluginMetadata>>,
    signal: AbortSignal,
  ): Promise<ThreadBadges> {
    const { id: threadId, projectId, parentThreadId } = thread;
    if (thread.deletedAt !== null) return null;
    const pluginLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
    const coordinator = readOrchestrator(metadata.agentOrchestrator, projectId, threadId, pluginLaunch);
    const team = coordinator ? null : await teamFromMetadata(metadata, threadId, projectId, pluginLaunch);
    const assignment = pluginLaunch && parentThreadId !== null ? readAssignment(metadata, projectId, parentThreadId) : null;

    const assignedTeam = assignment?.team ?? team;
    const [savedCoordinator, savedProfileTeam, savedAssignedTeam] = await Promise.all([
      coordinator ? findOrchestrator(coordinator.scope === "global" ? undefined : projectId, coordinator.id) : undefined,
      team ? findTeam(team.scope === "global" ? undefined : projectId, team.id) : undefined,
      assignedTeam && assignedTeam.id !== team?.id ? findTeam(projectId, assignedTeam.id) : undefined,
    ]);
    const profileColor = coordinator
      ? (savedCoordinator ? savedCoordinator.badgeColor : coordinator.badgeColor)
      : (savedProfileTeam ? savedProfileTeam.badgeColor : team?.badgeColor);
    const colorField = profileColor ? { color: profileColor } : {};
    const profile = coordinator
      ? { kind: "orchestrator" as const, name: coordinator.name, detail: coordinator.execution.model, ...colorField }
      : team ? { kind: "team" as const, name: team.name, detail: team.orchestrator.name, ...colorField } : undefined;
    const member = assignment?.member ?? team?.orchestrator;
    if (!member || !assignedTeam) return profile ? { profile } : null;

    const teamLead = !assignment || (team?.id === assignedTeam.id && team.orchestrator.id === member.id);
    const role = assignment?.role ?? (teamLead ? "Team lead" : "Worker");
    const assignmentLabel = role === "Team lead" ? assignedTeam.name : member.name;
    const savedTeam = assignedTeam.id === team?.id ? savedProfileTeam : savedAssignedTeam;
    const savedWorker = savedTeam?.workers.find(({ id }) => id === member.id);
    const agentColor = role === "Team lead"
      ? (savedTeam ? savedTeam.badgeColor : team?.badgeColor ?? assignment?.color)
      : (savedWorker ? savedWorker.badgeColor : assignment?.color);
    const [execution, topic] = await Promise.all([
      assignment?.model ? null : threads.defaultExecutionOptions({ threadId, signal }),
      assignment && thread.title === assignmentLabel ? legacyAssignmentTopic(threadId, signal) : undefined,
    ]);
    return {
      ...(topic ? { topic } : {}),
      ...(profile ? { profile } : {}),
      agent: {
        name: member.name,
        team: assignedTeam.name,
        role,
        model: assignment?.model || execution?.model || (teamLead ? team?.orchestrator.execution.model ?? null : null),
        ...(agentColor ? { color: agentColor } : {}),
      },
    };
  }

  async function mainOrchestrator(threadId: string, projectId: string, signal: AbortSignal) {
    const { thread, orchestrator } = await boundOrchestrator(threadId, projectId, signal);
    if (orchestrator === null) {
      throw new Error("This thread has no Project Workspace team coordinator. Follow the currently selected agent profile. If it is No profile, handle the request directly.");
    }
    const profile = await loadOrchestrator(orchestrator.scope === "global" ? undefined : projectId, orchestrator.id);
    if (profile.scope !== orchestrator.scope) throw new Error("This team coordinator no longer exists. Choose another profile.");
    return { thread, profile };
  }

  async function hasUnfinishedAssignments(threadId: string, projectId: string, signal: AbortSignal, includeWorkers = false) {
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const children = await threads.list({
        parentThreadId: threadId, projectId, originPluginId: bb.pluginId,
        archived: false, includeHidden: true, limit, offset, signal,
      });
      const assignments = children.filter((child) => child.originKind !== "fork");
      if (assignments.some((child) => (
        (child.status !== "idle" && child.status !== "error") || child.queuedWork === "waiting" || child.hasPendingInteraction
      ))) return true;
      if (includeWorkers) {
        for (const team of assignments) {
          if (await hasUnfinishedAssignments(team.id, projectId, signal)) return true;
        }
      }
      if (children.length < limit) return false;
    }
  }

  bb.agents.configure(({ origin, pluginMetadata, project, provider, thread }) => {
    if (provider.id === "codex" && origin.pluginId === bb.pluginId && origin.kind !== "fork" && thread.parentThreadId === null) {
      // Codex keeps the native tools and instructions from thread creation on resume.
      // Keep that setup stable and resolve the selected profile on every request.
      return {
        tools: [profileTool, listTeamsTool, delegateTeamTool, ...teamLeadTools],
        skills: [],
        instructions: switchableProfileInstructions,
      };
    }
    const allowLaunch = origin.pluginId === bb.pluginId && origin.kind !== "fork";
    const orchestrator = readOrchestrator(pluginMetadata.agentOrchestrator, project.id, thread.id, allowLaunch);
    if (orchestrator !== null) {
      return { tools: [listTeamsTool, delegateTeamTool, resultTool], skills: [], instructions: mainOrchestratorInstructions(orchestrator) };
    }
    const binding = teamBindingSchema.safeParse(pluginMetadata.agentTeam).data;
    const team = readBinding(binding, project.id, thread.id);
    if (team !== null && (binding?.threadId === thread.id || allowLaunch)) {
      const delegated = isDelegatedTeam(pluginMetadata, project.id, thread.parentThreadId, team);
      return { tools: delegated ? [...teamLeadTools, teamResultTool] : teamLeadTools, skills: [], instructions: orchestratorInstructions(team, delegated) };
    }
    if (origin.pluginId === bb.pluginId && origin.kind !== "fork" && thread.parentThreadId &&
      readAssignment(pluginMetadata, project.id, thread.parentThreadId)?.role === "Worker") {
      return {
        tools: workerTools, skills: [],
        instructions: `Use ${chatReadTool} only when you need more team context. Use ${chatPostTool} for useful intermediate findings or blockers. Your final outcome appears in the shared discussion automatically.`,
      };
    }
    const launch = origin.pluginId === bb.pluginId && origin.kind !== "fork" ? launchSchema.safeParse(pluginMetadata.agentTeamLaunch) : null;
    return launch?.success
      ? { tools: teamLeadTools, skills: [], instructions: [teamSelectionInstructions, teamDelegationInstructions, teamChatInstructions, assignmentCompletionInstructions, launch.data.instructions].join("\n") }
      : noAgentTools;
  });

  bb.agents.registerTool({
    name: profileTool,
    experimental_alwaysListed: true,
    description: "Read this thread’s active Project Workspace agent profile and its current instructions before working on a new request.",
    parameters: z.object({}),
    presentation: { label: { pending: "Checking agent profile", completed: "Checked agent profile" } },
    async execute(_params, { threadId, projectId, signal }) {
      const { thread, orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (orchestrator !== null) return mainOrchestratorInstructions(orchestrator);
      const metadata = await threads.getPluginMetadata({ threadId, signal });
      const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
      const team = await teamFromMetadata(metadata, threadId, projectId, allowLaunch);
      return team === null ? noProfileInstructions : orchestratorInstructions(team, isDelegatedTeam(metadata, projectId, thread.parentThreadId, team));
    },
  });

  bb.agents.registerTool({
    name: delegateTool,
    experimental_alwaysListed: true,
    description: "Delegate a task to one of the configured Project Workspace roles. Returns the ID of the new assignment chat immediately.",
    parameters: z.object({ roleId: z.uuid(), task: agentPromptSchema }),
    presentation: { label: { pending: "Assigning task", completed: "Assigned task" } },
    async execute({ roleId, task }, { threadId, projectId, signal }) {
      const [parent, metadata] = await Promise.all([
        threads.get({ threadId, signal }), threads.getPluginMetadata({ threadId, signal }),
      ]);
      const allowLaunch = parent.originPluginId === bb.pluginId && parent.originKind !== "fork";
      const team = await teamFromMetadata(metadata, threadId, projectId, allowLaunch);
      if (team === null) throw new Error("This thread has no Project Workspace team. Follow the currently selected agent profile. If it is No profile, handle the request directly.");
      const worker = team.workers.find(({ id }) => id === roleId);
      if (worker === undefined) throw new Error("Choose a role ID from the team configured for this chat.");

      const coordinator = parent.originPluginId === bb.pluginId && parent.originKind !== "fork" && parent.parentThreadId !== null
        ? readAssignment(metadata, projectId, parent.parentThreadId)?.coordinator : undefined;
      signal.throwIfAborted();
      const usageAssignment = {
        team: { id: team.id, name: team.name },
        member: { id: worker.id, name: worker.name },
        role: "Worker" as const,
        model: worker.execution.model,
        ...(worker.badgeColor ? { color: worker.badgeColor } : {}),
        ...(coordinator ? { coordinator } : {}),
      };
      return dispatchWorker(threadId, async () => {
        if (completing.has(threadId) || await kv.get(teamResultKey(threadId)) !== undefined || completing.has(threadId)) {
          throw new Error("This team assignment is completing or already complete.");
        }
        signal.throwIfAborted();
        const child = await threads.spawn({
          ...agentExecution(worker),
          projectId,
          environment: assignmentEnvironment(parent),
          parentThreadId: threadId,
          parentNotifications: "auto",
          pluginMetadata: {
            usageAssignment,
            usageSignature: signAssignment(projectId, threadId, usageAssignment).toString("hex"),
          },
          input: [
            { type: "text", mentions: [], text: task },
            { type: "text", mentions: [], visibility: "agent-only", text: [
              `Your team role is ${JSON.stringify(worker.name)}.`,
              worker.instructions,
              "Report the outcome, any changes, and any blockers in your final response so the orchestrator can use it.",
            ].join("\n") },
          ],
        });
        conversation.add(leadRoom(threadId, projectId, team), {
          author: team.orchestrator.name, kind: "task", text: task, threadId: child.id, recipient: worker.name,
        });
        return JSON.stringify({ threadId: child.id, role: worker.name, status: child.status });
      });
    },
  });

  bb.agents.registerTool({
    name: chatReadTool,
    experimental_alwaysListed: true,
    description: "Read a bounded page of the shared discussion for your team assignment, or one message by ID.",
    parameters: teamChatPageSchema.extend({
      limit: z.number().int().min(1).max(10).optional(),
      messageId: z.number().int().positive().optional(),
    }),
    presentation: { label: { pending: "Reading team chat", completed: "Read team chat" } },
    async execute({ before, limit = 5, messageId }, { threadId, projectId, signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      if (!member) throw new Error("This thread has no Project Workspace team chat.");
      if (messageId !== undefined) {
        const message = conversation.get(member.room, messageId);
        if (!message) throw new Error("That message is not in this team's chat.");
        return JSON.stringify(message);
      }
      const page = conversation.read(member.room, { before, limit });
      return JSON.stringify({
        ...page,
        messages: page.messages.map((entry) => ({
          ...entry, text: entry.text.slice(0, 1200), truncated: entry.text.length > 1200,
        })),
      });
    },
  });

  bb.agents.registerTool({
    name: chatPostTool,
    experimental_alwaysListed: true,
    description: "Post a plan, decision, progress update, or blocker in your shared team chat. Does not start a turn for any participant.",
    parameters: z.object({ message: z.string().trim().min(1).max(12000) }),
    presentation: { label: { pending: "Posting to team chat", completed: "Posted to team chat" } },
    async execute({ message }, { threadId, projectId, signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      if (!member) throw new Error("This thread has no Project Workspace team chat.");
      signal.throwIfAborted();
      conversation.add(member.room, { author: member.author, kind: "message", text: message, threadId });
      return "Posted to the team chat.";
    },
  });

  bb.agents.registerTool({
    name: followUpTool,
    experimental_alwaysListed: true,
    description: "Send a clarification, correction, or recheck to an existing worker in your team and continue in that worker's thread.",
    parameters: z.object({ assignmentId: threadIdSchema, task: agentPromptSchema }),
    presentation: { label: { pending: "Sending worker follow-up", completed: "Sent worker follow-up" } },
    async execute({ assignmentId, task }, { threadId, projectId, signal }) {
      const lead = await teamChatMember(threadId, projectId, signal);
      if (!lead?.isLead) throw new Error("Only the team lead can follow up with a worker.");
      const worker = await teamChatMember(assignmentId, projectId, signal);
      if (!worker || worker.isLead || worker.room.leadId !== threadId || worker.room.teamId !== lead.room.teamId) {
        throw new Error("This worker assignment does not belong to this team chat.");
      }
      return dispatchWorker(threadId, async () => {
        if (completing.has(threadId) || await kv.get(teamResultKey(threadId)) !== undefined || completing.has(threadId)) {
          throw new Error("This team assignment is completing or already complete.");
        }
        signal.throwIfAborted();
        conversation.add(lead.room, {
          author: lead.author, kind: "task", text: task, threadId: assignmentId, recipient: worker.author,
        });
        try {
          const result = await threads.send({
            threadId: assignmentId, senderThreadId: threadId, mode: "auto",
            input: [{ type: "text", mentions: [], text: task }],
          });
          return JSON.stringify({ threadId: assignmentId, role: worker.author, delivery: result.delivery });
        } catch (error) {
          conversation.add(lead.room, {
            author: lead.author, kind: "error", text: "The follow-up could not be sent.", threadId: assignmentId, recipient: worker.author,
          });
          throw error;
        }
      });
    },
  });

  bb.agents.registerTool({
    name: listTeamsTool,
    experimental_alwaysListed: true,
    description: "List the teams this team coordinator can engage, with their IDs and roles.",
    parameters: z.object({ offset: z.number().int().nonnegative().optional() }),
    presentation: { label: { pending: "Finding available teams", completed: "Listed available teams" } },
    async execute({ offset = 0 }, { threadId, projectId, signal }) {
      const { profile } = await mainOrchestrator(threadId, projectId, signal);
      const allowed = new Set(profile.teamIds);
      const available = (await listTeams(profile.scope === "global" ? undefined : projectId)).filter(({ id }) => allowed.has(id));
      const end = offset + 20;
      return JSON.stringify({
        teams: available.slice(offset, end).map(({ id, name, orchestrator, workers }) => ({
          id, name, lead: orchestrator.name, responsibilities: instructionsPreview(orchestrator.instructions), roles: workers.map(({ name }) => name),
        })),
        nextOffset: end < available.length ? end : null,
      });
    },
  });

  bb.agents.registerTool({
    name: delegateTeamTool,
    experimental_alwaysListed: true,
    description: "Give an assignment to an available team through its lead. Returns the team's new thread ID.",
    parameters: z.object({ teamId: z.uuid(), task: agentPromptSchema }),
    presentation: { label: { pending: "Assigning team", completed: "Assigned team" } },
    async execute({ teamId, task }, { threadId, projectId, signal }) {
      const { thread: parent, profile } = await mainOrchestrator(threadId, projectId, signal);
      if (!profile.teamIds.includes(teamId)) throw new Error("This team is not available to the team coordinator.");
      const team = await loadTeam(profile.scope === "global" ? undefined : projectId, teamId);
      const binding = { projectId, team };
      const usageAssignment = {
        team: { id: team.id, name: team.name },
        member: { id: team.orchestrator.id, name: team.orchestrator.name },
        role: "Team lead" as const,
        model: team.orchestrator.execution.model,
        ...(team.badgeColor ? { color: team.badgeColor } : {}),
        coordinator: { id: profile.id, name: profile.name },
      };
      signal.throwIfAborted();
      const child = await threads.spawn({
        ...agentExecution(team.orchestrator),
        projectId,
        environment: assignmentEnvironment(parent),
        parentThreadId: threadId,
        parentNotifications: "auto",
        pluginMetadata: {
          agentTeam: { ...binding, signature: sign(binding).toString("hex") },
          usageAssignment,
          usageSignature: signAssignment(projectId, threadId, usageAssignment).toString("hex"),
        },
        input: [{ type: "text", mentions: [], text: task }],
      });
      conversation.add(leadRoom(child.id, projectId, team), {
        author: profile.name, kind: "task", text: task, threadId, recipient: team.orchestrator.name,
      });
      return JSON.stringify({ threadId: child.id, team: team.name, status: child.status });
    },
  });

  bb.agents.registerTool({
    name: teamResultTool,
    description: "Record a team assignment's final result for the team coordinator after all worker assignments finish.",
    parameters: z.object({ result: z.string().trim().min(1).max(12000) }),
    presentation: { label: { pending: "Recording team result", completed: "Recorded team result" } },
    async execute({ result }, { threadId, projectId, signal }) {
      const [thread, metadata] = await Promise.all([
        projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
      ]);
      const team = readBinding(metadata.agentTeam, projectId, threadId);
      if (team === null || !isDelegatedTeam(metadata, projectId, thread.parentThreadId, team)) {
        throw new Error("Only the lead of a delegated team can complete its assignment.");
      }
      if (dispatching.has(threadId) || await hasUnfinishedAssignments(threadId, projectId, signal) || dispatching.has(threadId)) {
        throw new Error("The team still has unfinished worker assignments.");
      }
      signal.throwIfAborted();
      if (completing.has(threadId)) throw new Error("This team result is already being recorded.");
      completing.add(threadId);
      try {
        const previous = await kv.get<string>(teamResultKey(threadId));
        if (previous !== undefined && previous !== result) throw new Error("This team assignment is already complete.");
        if (previous === undefined) await kv.set(teamResultKey(threadId), result);
        conversation.add(leadRoom(threadId, projectId, team), {
          author: team.orchestrator.name, kind: "result", text: result, threadId, source: "team-final",
        });
      } finally {
        completing.delete(threadId);
      }
      return "Team result recorded. End the turn with a final report for the team coordinator.";
    },
  });

  bb.agents.registerTool({
    name: resultTool,
    description: "Read a delegated assignment's current status and, when finished, its result. The assignment must belong to this chat.",
    parameters: z.object({ assignmentId: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128) }),
    presentation: { label: { pending: "Reading assignment", completed: "Read assignment" } },
    async execute({ assignmentId }, { threadId, projectId, signal }) {
      const team = await chatTeam(threadId, projectId, signal);
      const main = team === null && (await boundOrchestrator(threadId, projectId, signal)).orchestrator !== null;
      if (team === null && !main) throw new Error("This thread has no Project Workspace team or team coordinator.");
      const child = await threads.get({ threadId: assignmentId, signal });
      if (child.parentThreadId !== threadId || child.projectId !== projectId || child.originPluginId !== bb.pluginId) {
        throw new Error("This assignment does not belong to the current chat.");
      }
      const pending = { threadId: child.id, status: "pending", result: null, truncated: false };
      if (main) {
        const result = await kv.get<string>(teamResultKey(assignmentId));
        if (result !== undefined) return JSON.stringify({ threadId: child.id, status: "completed", result, truncated: false });
        if (child.status === "idle") return JSON.stringify(pending);
      } else if (child.status === "idle" || child.status === "error") {
        const [assignment] = await threads.list({
          projectId, parentThreadId: threadId, threadIds: [assignmentId], includeHidden: true, limit: 1, signal,
        });
        if (assignment?.id === assignmentId && assignment.queuedWork === "waiting") return JSON.stringify(pending);
      }
      const output = child.status === "idle" || child.status === "error"
        ? (await threads.output({ threadId: assignmentId, signal })).output
        : null;
      return JSON.stringify({
        threadId: assignmentId,
        status: child.status,
        result: output?.slice(0, 12000) ?? null,
        truncated: output !== null && output.length > 12000,
      });
    },
  });

  const profileWrites = new Map<string, Promise<void>>();

  async function saveProfile(
    projectId: string | undefined, profile: { id: string }, projectPrefix: string, globalPrefix: string,
  ) {
    const globalKey = globalPrefix + profile.id;
    const previous = profileWrites.get(globalKey);
    const write = async () => {
      if (projectId === undefined) {
        const keys = await kv.list(projectPrefix);
        if (keys.some((key) => key.endsWith(":" + profile.id))) {
          throw new Error("This ID belongs to a project profile. Duplicate it to create a global profile.");
        }
        await kv.set(globalKey, profile);
      } else {
        if (await kv.get(globalKey) !== undefined) {
          throw new Error("This ID belongs to a global profile. Duplicate it to create a project profile.");
        }
        await kv.set(`${projectPrefix}${projectId}:${profile.id}`, profile);
      }
    };
    const pending = previous ? previous.then(write, write) : write();
    profileWrites.set(globalKey, pending);
    try {
      await pending;
    } finally {
      if (profileWrites.get(globalKey) === pending) profileWrites.delete(globalKey);
    }
  }

  async function requireAvailableTeams(projectId: string, profile: Awaited<ReturnType<typeof loadOrchestrator>>) {
    const target = profile.scope === "global" ? undefined : projectId;
    const teams = await Promise.all(profile.teamIds.map((id) => findTeam(target, id)));
    if (!teams.some(Boolean)) throw new Error("This coordinator has no available teams. Update its team selection in Agent profiles.");
    return coordinatorRoleSchema.parse(profile);
  }

  async function catalogProject(projectId: string | undefined, signal: AbortSignal) {
    if (projectId !== undefined) await projects.get({ projectId, signal });
  }

  async function mutationProject(projectId: string | undefined, scope: "project" | "global" | undefined, signal: AbortSignal) {
    await catalogProject(projectId, signal);
    if (scope === "global") return undefined;
    if (projectId === undefined) throw new Error("Choose a project for this profile.");
    return projectId;
  }

  bb.rpc.register(agentTeamRpc, {
    async agent_team_chat({ projectId, threadId, before, limit }, { experimental_signal: signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      return member ? conversation.read(member.room, { before, limit }) : null;
    },
    async agent_orchestrators_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return listOrchestrators(projectId);
    },
    async agent_orchestrators_save({ projectId, scope, orchestrator }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      await Promise.all(orchestrator.teamIds.map((teamId) => loadTeam(target, teamId)));
      const { scope: _scope, ...config } = orchestrator;
      const profile = mainOrchestratorSchema.parse(target === undefined ? { ...config, scope: "global" } : config);
      await saveProfile(target, profile, projectOrchestratorPrefix, globalOrchestratorPrefix);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return profile;
    },
    async agent_orchestrators_delete({ projectId, scope, orchestratorId }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const prefix = target === undefined ? globalOrchestratorPrefix : orchestratorPrefix(target);
      await kv.delete(prefix + orchestratorId);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return null;
    },
    async agent_orchestrator_prepare({ projectId, orchestratorId }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      const orchestrator = await requireAvailableTeams(projectId, await loadOrchestrator(projectId, orchestratorId));
      const binding = { projectId, orchestrator };
      return { ...binding, signature: signOrchestrator(binding) };
    },
    async agent_teams_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return listTeams(projectId);
    },
    async agent_teams_save({ projectId, scope, team }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const { scope: _scope, ...config } = team;
      const profile = agentTeamSchema.parse(target === undefined ? { ...config, scope: "global" } : config);
      await saveProfile(target, profile, projectTeamPrefix, globalTeamPrefix);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return profile;
    },
    async agent_teams_delete({ projectId, scope, teamId }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const prefix = target === undefined ? globalTeamPrefix : teamPrefix(target);
      await kv.delete(prefix + teamId);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return null;
    },
    async agent_thread_prepare({ projectId, teamId }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      const team = await loadTeam(projectId, teamId);
      const binding = { projectId, team };
      return { ...binding, signature: sign(binding).toString("hex") };
    },
    async agent_thread_get({ projectId, threadId }, { experimental_signal: signal }) {
      const { orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (orchestrator !== null) return { id: orchestrator.id, name: orchestrator.name, kind: "orchestrator" as const };
      const team = await chatTeam(threadId, projectId, signal);
      return team === null ? null : { id: team.id, name: team.name };
    },
    async agent_thread_badges({ keys }, { experimental_signal: signal }) {
      const ids = [...new Set(keys)];
      const badges = new Map<string, ThreadBadges>(ids.map((id) => [id, null]));
      for (let offset = 0; offset < ids.length; offset += 200) {
        const batch = await threads.experimental_listPluginMetadata({ threadIds: ids.slice(offset, offset + 200), signal });
        await Promise.all(batch.threads.map(async ({ threadId, metadata }) => {
          const thread = await threads.get({ threadId, signal });
          badges.set(threadId, await describeThreadBadges(thread, metadata, signal));
        }));
      }
      return Object.fromEntries(badges);
    },
    async agent_thread_last_model({ projectId, threadId }, { experimental_signal: signal }) {
      await projectThread(threadId, projectId, signal);
      const limit = 100;
      let beforeSeq: number | undefined;
      let lastUsedTurn: string | undefined;
      let acceptedRequest: string | undefined;
      let foundTurnStart = false;
      let nearTurnStart = false;
      for (;;) {
        const events = await threads.events.list({
          threadId, signal, order: "desc", beforeSeq, limit,
          types: [
            "turn/completed", "item/agentMessage/delta", "thread/tokenUsage/updated", "provider/modelFallback",
            "turn/started", "turn/input/accepted", "client/thread/start", "client/turn/start", "client/turn/requested",
          ],
        });
        for (const { type, data, scope } of events) {
          const turnId = scope.kind === "turn" ? scope.turnId : undefined;
          if (!lastUsedTurn) {
            const used = (type === "turn/completed" && data.status === "completed") ||
              (type === "item/agentMessage/delta" && Boolean(data.delta)) ||
              (type === "thread/tokenUsage/updated" && data.tokenUsage.last.totalTokens > 0);
            if (used) lastUsedTurn = turnId;
            continue;
          }
          const sameTurn = turnId === lastUsedTurn;
          if (sameTurn && type === "provider/modelFallback" && data.fallbackModel) return data.fallbackModel;
          if (sameTurn && type === "turn/input/accepted") acceptedRequest = data.clientRequestId;
          if (type === "turn/started") {
            nearTurnStart = sameTurn;
            foundTurnStart ||= sameTurn;
          }
          if (type === "client/thread/start" || type === "client/turn/start") {
            const { model } = data.request.params;
            if ((sameTurn || (turnId === undefined && nearTurnStart)) && typeof model === "string" && model) return model;
          }
          if (foundTurnStart && type === "client/turn/requested" && data.target.kind !== "steer" &&
            data.requestId === acceptedRequest && data.execution.model) {
            return data.execution.model;
          }
        }
        if (events.length < limit) return null;
        beforeSeq = events[events.length - 1].seq;
      }
    },
    async agent_thread_set(selection, { experimental_signal: signal }) {
      const { projectId, threadId } = selection;
      const orchestrator = "orchestratorId" in selection
        ? await requireAvailableTeams(projectId, await loadOrchestrator(projectId, selection.orchestratorId)) : null;
      const teamId = "teamId" in selection ? selection.teamId : null;
      const team = teamId === null ? null : await loadTeam(projectId, teamId);
      const current = await boundOrchestrator(threadId, projectId, signal);
      if (await hasUnfinishedAssignments(threadId, projectId, signal, current.orchestrator !== null)) {
        throw new Error("Change the team after its unfinished assignments are resolved.");
      }
      const thread = await projectThread(threadId, projectId, signal);
      if ((thread.status !== "idle" && thread.status !== "error") || thread.queuedMessageCount > 0) {
        throw new Error("Change the team after the thread finishes its current and queued messages.");
      }
      // Reconstruct the provider session on the next send with the new tool list.
      await threads.stop({ threadId });
      if (orchestrator !== null) {
        const binding = { projectId, threadId, orchestrator };
        await threads.updatePluginMetadata({
          threadId,
          set: { agentOrchestrator: { ...binding, signature: signOrchestrator(binding) } },
          remove: ["agentTeam", "agentTeamLaunch"],
        });
        bb.rpc.experimental_invalidate([threadBadgesTag(threadId)]);
        return { id: orchestrator.id, name: orchestrator.name, kind: "orchestrator" as const };
      }
      if (team === null) {
        await threads.updatePluginMetadata({ threadId, remove: ["agentTeam", "agentTeamLaunch", "agentOrchestrator"] });
        bb.rpc.experimental_invalidate([threadBadgesTag(threadId)]);
        return null;
      }
      const binding = { projectId, threadId, team };
      await threads.updatePluginMetadata({
        threadId,
        set: { agentTeam: { ...binding, signature: sign(binding).toString("hex") } },
        remove: ["agentTeamLaunch", "agentOrchestrator"],
      });
      bb.rpc.experimental_invalidate([threadBadgesTag(threadId)]);
      return { id: team.id, name: team.name };
    },
  });

  bb.events.on("experimental_thread.settled", async (event) => {
    const { thread, outcome } = event;
    if (outcome === "deleted" || thread.originPluginId !== bb.pluginId || !thread.parentThreadId || thread.originKind === "fork") return;
    const metadata = await threads.getPluginMetadata({ threadId: thread.id });
    const worker = workerMembership(thread, metadata);
    if (!worker) return;
    const lead = await threads.get({ threadId: worker.room.leadId });
    if (lead.deletedAt !== null || lead.projectId !== worker.room.projectId) return;

    if (outcome === "cancelled" || outcome === "archived") {
      conversation.add(worker.room, {
        author: worker.author, kind: "error", threadId: thread.id,
        text: outcome === "archived" ? "The worker thread was archived." : "A queued worker request was cancelled.",
        source: outcome === "archived" ? `archived:${thread.id}:${thread.archivedAt}` : `cancelled:${thread.id}:${event.entry.id}`,
      });
      return;
    }

    const [terminal] = await threads.events.list({ threadId: thread.id, types: ["turn/completed"], order: "desc", limit: 1 });
    const text = outcome === "failed" ? event.error || "The worker's turn failed."
      : event.lastAssistantText || "The worker's turn ended without a written result.";
    conversation.add(worker.room, {
      author: worker.author, kind: outcome === "failed" ? "error" : "result", text: text.slice(0, 24000), threadId: thread.id,
      source: `${outcome}:${thread.id}:${terminal?.seq ?? thread.updatedAt}`,
    });
  });

  for (const event of ["thread.active", "thread.idle", "thread.failed"] as const) {
    bb.events.on(event, ({ thread }) => { bb.rpc.experimental_invalidate([threadModelTag(thread.id)]); });
  }

  bb.experimental_hooks.on("thread.delete_finalize", async ({ threadId }) => {
    conversation.delete(threadId);
    await Promise.all([kv.delete(chatKey(threadId)), kv.delete(teamResultKey(threadId))]);
    return { action: "proceed" };
  });

  return {
    listTeams,
    teamFromMetadata,
    listOrchestrators,
    orchestratorFromMetadata,
    readAssignment,
  };
}
