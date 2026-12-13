import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { agentTeamRpc, type AgentTeam, type MainOrchestrator, type TeamBinding } from "../lib/agent-team-contract";

const projectId = "proj_agent_test";
const rootId = "thr_orchestrator";
const childId = "thr_reviewer";
const pluginId = "project-workspace";
const context = { projectId, threadId: rootId };
const delegate = "project_workspace_delegate";
const assignmentResult = "project_workspace_assignment_result";
const availableTeams = "project_workspace_available_teams";
const delegateTeam = "project_workspace_delegate_team";
const completeTeam = "project_workspace_complete_team_assignment";
const readChat = "project_workspace_read_team_chat";
const postChat = "project_workspace_post_team_message";
const followUp = "project_workspace_follow_up_worker";
const leadTools = [delegate, assignmentResult, readChat, postChat, followUp];

function makeTeam(): AgentTeam {
  return {
    id: randomUUID(),
    name: "Build and review",
    orchestrator: {
      id: randomUUID(),
      name: "Coordinator",
      instructions: "Collect the review findings.",
      execution: { providerId: "codex", model: "orchestrator-model", reasoningLevel: "high" },
    },
    workers: [{
      id: randomUUID(),
      name: "Reviewer",
      instructions: "Review the diff without making changes.",
      execution: { providerId: "claude-code", model: "reviewer-model", reasoningLevel: "" },
    }],
  };
}

async function setup({ launchedByWorkspace = false } = {}) {
  const output = vi.fn(async () => ({ output: "Review complete." }));
  const root = makeThreadResponse({ id: rootId, projectId, environmentId: "env_worktree", status: "idle", originPluginId: launchedByWorkspace ? pluginId : null });
  const child = makeThreadResponse({ id: childId, projectId, parentThreadId: rootId, originPluginId: pluginId, status: "idle" });
  const assignment = { ...child, queuedWork: "none" as "none" | "waiting", hasPendingInteraction: false };
  const assignments = [assignment];
  const metadata = new Map<string, Record<string, unknown>>();
  const fake = createFakePluginHost({
    pluginId,
    sdk: {
      projects: { get: async () => ({ id: projectId }) },
      threads: {
        list: async ({ offset = 0, limit }) => assignments.slice(offset, offset + limit),
        spawn: async ({ parentThreadId }) => parentThreadId ? child : root,
        get: async ({ threadId }) => threadId === rootId ? root : child,
        getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set, remove }) => {
          const next = { ...metadata.get(threadId), ...set };
          for (const key of remove ?? []) delete next[key];
          metadata.set(threadId, next);
          return next;
        },
        stop: async () => ({ ok: true, status: "idle" }),
        output,
      },
    },
  });
  await plugin(fake.bb);
  return { ...fake, output, metadata, assignment, assignments };
}

describe("Project Workspace agent teams", () => {
  it("shares global profiles across projects and enforces coordinator scope when saving and delegating", async () => {
    const { harness, metadata } = await setup({ launchedByWorkspace: true });
    const { callRpc, callAgentTool } = harness.behavior;
    const otherProject = "proj_other";
    const local = { ...makeTeam(), name: "Local team" };
    const other = { ...makeTeam(), name: "Other project team" };
    const global = { ...makeTeam(), name: "Global team" };
    const globalCoordinator = { ...makeTeam().orchestrator, teamIds: [global.id] };
    const localCoordinator = { ...makeTeam().orchestrator, teamIds: [local.id, global.id] };
    const task = "Review the changes.";
    try {
      await callRpc("agent_teams_save", { projectId, team: local });
      await callRpc("agent_teams_save", { projectId: otherProject, team: other });
      await callRpc("agent_teams_save", { scope: "global", team: global });
      await expect(callRpc("agent_teams_save", { scope: "global", team: local })).rejects.toThrow(/project profile/);
      await expect(callRpc("agent_teams_save", { projectId: otherProject, team: global })).rejects.toThrow(/global profile/);

      expect(await callRpc("agent_teams_list", {})).toEqual([{ ...global, scope: "global" }]);
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([{ ...global, scope: "global" }, local]);
      expect(await callRpc("agent_teams_list", { projectId: otherProject })).toEqual([{ ...global, scope: "global" }, other]);
      expect(await callRpc("agent_thread_prepare", { projectId: otherProject, teamId: global.id })).toMatchObject({
        projectId: otherProject, team: { id: global.id, scope: "global" },
      });

      await expect(callRpc("agent_orchestrators_save", {
        projectId, scope: "global", orchestrator: { ...globalCoordinator, teamIds: [local.id] },
      })).rejects.toThrow(/team no longer exists/);
      await callRpc("agent_orchestrators_save", { scope: "global", orchestrator: globalCoordinator });
      await callRpc("agent_orchestrators_save", { projectId, orchestrator: localCoordinator });
      expect(await callRpc("agent_orchestrators_list", { projectId: otherProject })).toEqual([{ ...globalCoordinator, scope: "global" }]);

      const prepare = (id: string, project = projectId) => callRpc("agent_orchestrator_prepare", { projectId: project, orchestratorId: id });
      expect(await prepare(globalCoordinator.id, otherProject)).toMatchObject({ projectId: otherProject, orchestrator: { scope: "global" } });
      await expect(prepare(localCoordinator.id, otherProject)).rejects.toThrow(/coordinator no longer exists/);
      metadata.set(rootId, { agentOrchestrator: await prepare(globalCoordinator.id) });
      const availableIds = async () => JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams.map(({ id }: { id: string }) => id);
      expect(await availableIds()).toEqual([global.id]);
      await expect(callAgentTool(delegateTeam, { teamId: local.id, task }, context)).rejects.toThrow(/not available/);
      await expect(callAgentTool(delegateTeam, { teamId: global.id, task }, context)).resolves.toContain(childId);

      metadata.set(rootId, { agentOrchestrator: await prepare(localCoordinator.id) });
      expect(await availableIds()).toEqual([global.id, local.id]);
      await expect(callAgentTool(delegateTeam, { teamId: local.id, task }, context)).resolves.toContain(childId);
      await callRpc("agent_teams_delete", { projectId, scope: "global", teamId: global.id });
      await expect(prepare(globalCoordinator.id)).rejects.toThrow(/no available teams/);
      expect(await availableIds()).toEqual([local.id]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("routes one request to multiple allowed teams and collects their final reports", async () => {
    const root = makeThreadResponse({ id: rootId, projectId, environmentId: "env_worktree", originPluginId: pluginId });
    const records = new Map([[root.id, root]]);
    const metadata = new Map<string, PluginAgentConfigurationContext["pluginMetadata"]>();
    const readEvents = vi.fn(async (): Promise<unknown[]> => [{
      type: "client/turn/requested",
      data: {
        target: { kind: "thread-start" },
        input: [
          { type: "text", visibility: "agent-only", text: "Internal role instructions" },
          { type: "text", text: "Implement the\n export." },
        ],
      },
    }]);
    const { bb, harness } = createFakePluginHost({
      pluginId,
      sdk: {
        projects: { get: async ({ projectId }) => ({ id: projectId }) },
        threads: {
          get: async ({ threadId }) => records.get(threadId)!,
          getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
          experimental_listPluginMetadata: async ({ threadIds }) => ({
            threads: threadIds.flatMap((threadId) => {
              const value = metadata.get(threadId);
              return value ? [{ threadId, metadata: value }] : [];
            }),
          }),
          events: { list: readEvents as unknown as BbPluginApi["sdk"]["threads"]["events"]["list"] },
          send: async () => ({ ok: true, delivery: "sent", messageSequence: 4 }),
          list: async ({ parentThreadId, limit, offset = 0 }) => [...records.values()]
            .filter((thread) => thread.parentThreadId === parentThreadId)
            .slice(offset, offset + limit)
            .map((thread) => ({ ...thread, queuedWork: "none", hasPendingInteraction: false })),
          spawn: async ({ parentThreadId, pluginMetadata, title }) => {
            const child = makeThreadResponse({ id: `thr_${records.size}`, projectId, parentThreadId, originPluginId: pluginId, status: "idle", title: title ?? null });
            records.set(child.id, child);
            metadata.set(child.id, pluginMetadata ?? {});
            return child;
          },
        },
      },
    });
    await plugin(bb);
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const build = { ...makeTeam(), name: "Development" };
    const review = { ...makeTeam(), name: "Review" };
    const other = { ...makeTeam(), name: "Other" };
    const profile: MainOrchestrator = { ...makeTeam().orchestrator, name: "Release coordinator", teamIds: [build.id, review.id] };
    const configure = (threadId: string) => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId }, project: { id: projectId },
      thread: { id: threadId, parentThreadId: records.get(threadId)!.parentThreadId }, pluginMetadata: metadata.get(threadId),
    }));

    try {
      for (const team of [build, review, other]) await callRpc("agent_teams_save", { projectId, team });
      await expect(callRpc("agent_orchestrators_save", {
        projectId: "proj_other", orchestrator: profile,
      })).rejects.toThrow(/team no longer exists/);
      expect(await callRpc("agent_orchestrators_save", { projectId, orchestrator: profile })).toEqual(profile);
      expect(await callRpc("agent_orchestrators_list", { projectId })).toEqual([profile]);
      const binding = await callRpc("agent_orchestrator_prepare", { projectId, orchestratorId: profile.id });
      metadata.set(rootId, { agentOrchestrator: binding } as PluginAgentConfigurationContext["pluginMetadata"]);
      expect(await callRpc("agent_thread_get", context)).toEqual({ id: profile.id, name: profile.name, kind: "orchestrator" });
      const rootConfig = await configure(rootId);
      expect(rootConfig.tools.map(({ name }) => name)).toEqual([availableTeams, delegateTeam, assignmentResult]);
      expect(rootConfig.instructions).toContain("For every new user request, including short questions and small changes");
      expect(rootConfig.instructions).toContain(`Call ${delegateTeam} for at least one available team.`);
      expect(JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams.map(({ id }: { id: string }) => id))
        .toEqual([build.id, review.id]);
      await expect(callAgentTool(delegateTeam, { teamId: other.id, task: "Work." }, context)).rejects.toThrow(/not available/);

      const buildChat = JSON.parse(String(await callAgentTool(delegateTeam, { teamId: build.id, task: "Implement export." }, context)));
      const reviewChat = JSON.parse(String(await callAgentTool(delegateTeam, { teamId: review.id, task: "Check access rules." }, context)));
      expect(buildChat.threadId).not.toBe(reviewChat.threadId);
      expect(harness.sdk.callsTo("threads.spawn").map(([args]) => args)).toMatchObject([build, review].map((team) => ({
        parentThreadId: rootId, parentNotifications: "auto",
        model: team.orchestrator.execution.model, environment: { type: "reuse", environmentId: "env_worktree" },
      })));
      for (const [args] of harness.sdk.callsTo("threads.spawn")) expect(args).not.toHaveProperty("title");
      const leadConfig = await configure(buildChat.threadId);
      expect(leadConfig.instructions).toContain("delegate to a worker before recording the team's result");
      expect(leadConfig.tools.map(({ name }) => name).sort())
        .toEqual([...leadTools, completeTeam].sort());
      const buildContext = { projectId, threadId: buildChat.threadId };
      await callAgentTool(postChat, { message: "Check the existing endpoint and implement export." }, buildContext);
      const worker = JSON.parse(String(await callAgentTool(delegate, { roleId: build.workers[0].id, task: "Implement the endpoint." }, buildContext)));
      expect(records.get(worker.threadId)?.parentThreadId).toBe(buildChat.threadId);
      for (const id of [buildChat.threadId, worker.threadId]) {
        expect(metadata.get(id)).toMatchObject({ usageAssignment: { coordinator: { id: profile.id, name: profile.name } } });
      }
      expect((await configure(worker.threadId)).tools.map(({ name }) => name).sort()).toEqual([readChat, postChat].sort());
      const fork = makeThreadResponse({ id: "thr_fork", projectId, parentThreadId: buildChat.threadId, originPluginId: pluginId, originKind: "fork" });
      records.set(fork.id, fork);
      metadata.set(fork.id, metadata.get(worker.threadId)!);
      records.get(buildChat.threadId)!.title = "Manual topic";
      records.get(worker.threadId)!.title = build.workers[0].name;
      const keys = [rootId, buildChat.threadId, worker.threadId, fork.id, "thr_plain"];
      expect(await callRpc("agent_thread_badges", { keys })).toEqual({
        [rootId]: { profile: { kind: "orchestrator", name: profile.name, detail: profile.execution.model } },
        [buildChat.threadId]: {
          profile: { kind: "team", name: build.name, detail: build.orchestrator.name },
          agent: { name: build.orchestrator.name, team: build.name, role: "Team lead", model: build.orchestrator.execution.model },
        },
        [worker.threadId]: {
          topic: "Implement the export.",
          agent: { name: build.workers[0].name, team: build.name, role: "Worker", model: build.workers[0].execution.model },
        },
        [fork.id]: null,
        thr_plain: null,
      });
      expect(readEvents).toHaveBeenCalledOnce();
      expect(readEvents).toHaveBeenCalledWith(expect.objectContaining({ threadId: worker.threadId }));

      await callRpc("agent_orchestrators_save", { projectId, orchestrator: { ...profile, badgeColor: "#124577" } });
      await callRpc("agent_teams_save", { projectId, team: {
        ...build, badgeColor: "#165540", workers: [{ ...build.workers[0], badgeColor: "#8645bb" }],
      } });
      expect(await callRpc("agent_thread_badges", { keys })).toMatchObject({
        [rootId]: { profile: { color: "#124577" } },
        [buildChat.threadId]: { profile: { color: "#165540" } },
        [worker.threadId]: { agent: { color: "#8645bb" } },
      });

      const executedTurn = { kind: "turn", turnId: "used" };
      const failedTurn = { kind: "turn", turnId: "failed" };
      const threadScope = { kind: "thread" };
      const completion = { scope: executedTurn, type: "turn/completed", data: { status: "completed" } };
      const start = { scope: executedTurn, type: "turn/started", data: {} };
      const undispatched = { scope: threadScope, type: "client/turn/requested",
        data: { requestId: "pending", target: { kind: "auto" }, execution: { model: "queued-model" } } };
      readEvents.mockResolvedValueOnce([
        undispatched,
        { scope: failedTurn, type: "turn/completed", data: { status: "failed" } },
        { scope: failedTurn, type: "provider/modelFallback", data: { fallbackModel: "unused-model" } },
        completion,
        { scope: executedTurn, type: "provider/modelFallback", data: { fallbackModel: "fallback-model" } },
        start,
      ]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBe("fallback-model");
      readEvents.mockResolvedValueOnce([
        completion,
        { scope: executedTurn, type: "turn/input/accepted", data: { clientRequestId: "later" } },
        { scope: executedTurn, type: "client/turn/requested",
          data: { requestId: "later", target: { kind: "auto" }, execution: { model: "steering-model" } } },
        { scope: executedTurn, type: "turn/input/accepted", data: { clientRequestId: "accepted" } },
        start,
        { scope: threadScope, type: "client/turn/start", data: { request: { params: {} } } },
        { scope: threadScope, type: "client/turn/requested",
          data: { requestId: "accepted", target: { kind: "auto" }, execution: { model: "used-model" } } },
      ]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBe("used-model");
      readEvents.mockResolvedValueOnce([undispatched]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBeNull();
      const workerContext = { projectId, threadId: worker.threadId };
      const reviewContext = { projectId, threadId: reviewChat.threadId };
      const initialPage = agentTeamRpc.agent_team_chat.output.parse(await callRpc("agent_team_chat", { ...workerContext, limit: 2 }));
      expect(initialPage?.messages.map(({ kind, text }) => [kind, text])).toEqual([
        ["message", "Check the existing endpoint and implement export."],
        ["task", "Implement the endpoint."],
      ]);
      await expect(callRpc("agent_team_chat", { ...buildContext, before: initialPage!.nextBefore! })).resolves.toMatchObject({
        messages: [{ author: profile.name, text: "Implement export." }],
        nextBefore: null,
      });
      const entryId = initialPage!.messages[0].id;
      await expect(callAgentTool(readChat, { messageId: entryId }, reviewContext)).rejects.toThrow(/not in this team's chat/);
      await expect(callAgentTool(readChat, {}, context)).rejects.toThrow(/no Project Workspace team chat/);
      expect(JSON.parse(String(await callAgentTool(readChat, { messageId: entryId }, workerContext))))
        .toMatchObject({ text: "Check the existing endpoint and implement export." });

      await callAgentTool(postChat, { message: "Found a legacy caller." }, workerContext);
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
      readEvents.mockResolvedValueOnce([{ seq: 10 }]);
      const firstResult = { thread: records.get(worker.threadId)!, lastAssistantText: "Export implemented." };
      await expect(harness.behavior.emitThreadEvent("thread.idle", firstResult)).resolves.toEqual({ errors: [] });
      readEvents.mockResolvedValueOnce([{ seq: 10 }]);
      await expect(harness.behavior.emitThreadEvent("thread.idle", firstResult)).resolves.toEqual({ errors: [] });

      const followUpTask = { assignmentId: worker.threadId, task: "Cover the legacy caller too." };
      await expect(callAgentTool(followUp, followUpTask, workerContext)).rejects.toThrow(/Only the team lead/);
      await expect(callAgentTool(followUp, followUpTask, reviewContext)).rejects.toThrow(/does not belong/);
      expect(JSON.parse(String(await callAgentTool(followUp, followUpTask, buildContext))))
        .toMatchObject({ threadId: worker.threadId, delivery: "sent" });
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(3);
      expect(harness.sdk.callsTo("threads.send")).toEqual([[{
        threadId: worker.threadId, senderThreadId: buildChat.threadId, mode: "auto",
        input: [{ type: "text", mentions: [], text: followUpTask.task }],
      }]]);
      readEvents.mockResolvedValueOnce([{ seq: 20 }]);
      await expect(harness.behavior.emitThreadEvent("thread.idle", {
        thread: records.get(worker.threadId)!, lastAssistantText: "Legacy caller covered.",
      })).resolves.toEqual({ errors: [] });
      const room = agentTeamRpc.agent_team_chat.output.parse(await callRpc("agent_team_chat", buildContext));
      expect(room?.messages.slice(-4).map(({ kind, author, text }) => [kind, author, text])).toEqual([
        ["message", build.workers[0].name, "Found a legacy caller."],
        ["result", build.workers[0].name, "Export implemented."],
        ["task", build.orchestrator.name, followUpTask.task],
        ["result", build.workers[0].name, "Legacy caller covered."],
      ]);
      expect(room?.messages).toHaveLength(7);
      await expect(callRpc("agent_team_chat", reviewContext)).resolves.toMatchObject({
        messages: [{ text: "Check access rules." }],
      });

      records.get(worker.threadId)!.status = "active";
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: buildChat.threadId }, context))))
        .toMatchObject({ status: "pending", result: null });
      await expect(callAgentTool(completeTeam, { result: "Export is ready." }, buildContext)).rejects.toThrow(/unfinished worker/);
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      await expect(callAgentTool(assignmentResult, { assignmentId: worker.threadId }, context)).rejects.toThrow(/does not belong/);
      records.get(worker.threadId)!.status = "idle";
      await callAgentTool(completeTeam, { result: "Export is ready." }, buildContext);
      await expect(callAgentTool(followUp, followUpTask, buildContext)).rejects.toThrow(/already complete/);
      await expect(callRpc("agent_team_chat", { ...buildContext, limit: 1 })).resolves.toMatchObject({
        messages: [{ kind: "result", author: build.orchestrator.name, text: "Export is ready." }],
      });
      await callAgentTool(completeTeam, { result: "Access rules verified." }, { projectId, threadId: reviewChat.threadId });
      for (const [threadId, result] of [[buildChat.threadId, "Export is ready."], [reviewChat.threadId, "Access rules verified."]]) {
        expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: threadId }, context))))
          .toMatchObject({ status: "completed", result });
      }

      await callRpc("agent_orchestrators_save", { projectId, orchestrator: { ...profile, teamIds: [build.id] } });
      await expect(callAgentTool(delegateTeam, { teamId: review.id, task: "Review again." }, context)).rejects.toThrow(/not available/);
      await callRpc("agent_orchestrators_delete", { projectId, orchestratorId: profile.id });
      await expect(callAgentTool(delegateTeam, { teamId: build.id, task: "Build again." }, context)).rejects.toThrow(/no longer exists/);
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: reviewChat.threadId }, context))))
        .toMatchObject({ status: "completed", result: "Access rules verified." });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("persists project teams and applies the saved role settings to a parent and its worker", async () => {
    const { harness, output, metadata } = await setup({ launchedByWorkspace: true });
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const team = makeTeam();
    const reviewer = team.workers[0];
    team.badgeColor = "#195747";
    reviewer.badgeColor = "#643982";
    try {
      await callRpc("agent_teams_save", { projectId, team });
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([team]);
      expect(await callRpc("agent_teams_list", { projectId: "proj_other" })).toEqual([]);
      const agentTeam = await callRpc("agent_thread_prepare", { projectId, teamId: team.id }) as TeamBinding;
      metadata.set(rootId, { agentTeam });
      const config = await resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId },
        thread: { id: rootId },
        project: { id: projectId },
        pluginMetadata: { agentTeam },
      }));
      expect(config.tools.map(({ name }) => name).sort()).toEqual([...leadTools].sort());
      expect(config.instructions).toContain("Treat that selection as an explicit request to use its subagents.");
      expect(config.instructions).toContain("For every new user request, including short questions and small changes");
      expect(config.instructions).toContain(`Use ${delegate} to assign the work to at least one worker`);
      expect(config.instructions).toContain("If delegation is still blocked, tell the user why and leave the request pending.");
      expect(config.instructions).toContain(reviewer.id);
      expect((await resolveAgentConfiguration(makePluginAgentConfigurationContext())).tools).toEqual([]);

      await callRpc("agent_teams_delete", { projectId, teamId: team.id });
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([]);
      const delegation = await callAgentTool(delegate, { roleId: reviewer.id, task: "Review the diff." }, context);
      expect(delegation).toBe(JSON.stringify({ threadId: childId, role: "Reviewer", status: "idle" }));
      expect(harness.sdk.callsTo("threads.spawn")[0][0]).toMatchObject({
        projectId,
        parentThreadId: rootId,
        parentNotifications: "auto",
        environment: { type: "reuse", environmentId: "env_worktree" },
        providerId: "claude-code",
        model: "reviewer-model",
        executionInputSources: { providerId: "explicit", model: "explicit" },
        input: [
          { text: "Review the diff." },
          { visibility: "agent-only", text: expect.stringContaining(reviewer.instructions) },
        ],
      });

      expect(harness.sdk.callsTo("threads.spawn")[0][0]).not.toHaveProperty("title");
      const result = await callAgentTool(assignmentResult, { assignmentId: childId }, context);
      expect(result).toBe(JSON.stringify({ threadId: childId, status: "idle", result: "Review complete.", truncated: false }));
      expect(output).toHaveBeenCalledOnce();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("limits delegation and result reads to the current orchestrator and its configured roles", async () => {
    const { harness, output, metadata } = await setup();
    const { callRpc, callAgentTool } = harness.behavior;
    const team = makeTeam();
    const task = { roleId: team.workers[0].id, task: "Review." };
    try {
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      metadata.set("thr_unrelated", metadata.get(rootId)!);
      await expect(callAgentTool(delegate, task, { projectId, threadId: "thr_unrelated" })).rejects.toThrow(/has no Project Workspace team/);
      await expect(callAgentTool(delegate, { ...task, roleId: randomUUID() }, context)).rejects.toThrow(/role ID/);
      await expect(callAgentTool(assignmentResult, { assignmentId: rootId }, context)).rejects.toThrow(/does not belong/);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(output).not.toHaveBeenCalled();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("can change or remove a team on an ordinary existing thread", async () => {
    const { harness, metadata } = await setup();
    const { callRpc, resolveAgentConfiguration } = harness.behavior;
    const first = makeTeam();
    const second = { ...makeTeam(), name: "Second team" };
    const configuration = () => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId: null },
      thread: { id: rootId },
      project: { id: projectId },
      pluginMetadata: metadata.get(rootId) as PluginAgentConfigurationContext["pluginMetadata"],
    }));

    try {
      expect(await callRpc("agent_thread_get", context)).toBeNull();
      await callRpc("agent_teams_save", { projectId, team: first });
      await callRpc("agent_teams_save", { projectId, team: second });
      await callRpc("agent_thread_set", { ...context, teamId: first.id });
      const firstConfig = await configuration();
      expect(firstConfig.instructions).toContain(first.workers[0].id);
      expect(firstConfig.instructions).toContain("For every new user request");
      expect(await callRpc("agent_thread_set", { ...context, teamId: second.id })).toEqual({ id: second.id, name: second.name });
      expect((await configuration()).instructions).toContain(second.workers[0].id);
      expect(await callRpc("agent_thread_set", { ...context, teamId: null })).toBeNull();
      expect(await callRpc("agent_thread_get", context)).toBeNull();
      const noTeamConfig = await configuration();
      expect(noTeamConfig.tools).toEqual([]);
      expect(noTeamConfig.instructions ?? "").not.toContain("For every new user request");
      expect(harness.sdk.callsTo("threads.stop")).toHaveLength(3);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("uses the current profile through a stable Codex tool set after switching", async () => {
    const { harness, metadata } = await setup({ launchedByWorkspace: true });
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const first = makeTeam();
    const second = { ...makeTeam(), name: "Second team" };
    const coordinator = { ...first.orchestrator, name: "Main", teamIds: [first.id] };
    const profileTool = "project_workspace_current_profile";
    const configuration = () => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId },
      provider: { id: "codex" },
      thread: { id: rootId },
      project: { id: projectId },
      pluginMetadata: metadata.get(rootId) as PluginAgentConfigurationContext["pluginMetadata"],
    }));

    try {
      const initial = await configuration();
      expect(initial.tools.map(({ name }) => name).sort()).toEqual([profileTool, availableTeams, delegateTeam, ...leadTools].sort());
      expect(initial.instructions).toContain(profileTool);
      await callRpc("agent_teams_save", { projectId, team: first });
      await callRpc("agent_teams_save", { projectId, team: second });
      await callRpc("agent_orchestrators_save", { projectId, orchestrator: coordinator });

      await callRpc("agent_thread_set", { ...context, orchestratorId: coordinator.id });
      expect(await configuration()).toEqual(initial);
      expect(await callAgentTool(profileTool, {}, context)).toContain('"Main"');
      expect(JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams).toEqual([
        expect.objectContaining({ id: first.id }),
      ]);

      await callRpc("agent_thread_set", { ...context, teamId: null });
      expect(await configuration()).toEqual(initial);
      expect(await callAgentTool(profileTool, {}, context)).toContain("No profile");
      await expect(callAgentTool(delegateTeam, { teamId: first.id, task: "Test assignment." }, context))
        .rejects.toThrow(/has no Project Workspace team coordinator/);

      await callRpc("agent_thread_set", { ...context, teamId: second.id });
      expect(await configuration()).toEqual(initial);
      const instructions = await callAgentTool(profileTool, {}, context);
      expect(instructions).toContain(second.workers[0].id);
      expect(instructions).not.toContain(first.workers[0].id);
      await expect(callAgentTool(delegate, { roleId: first.workers[0].id, task: "Test assignment." }, context))
        .rejects.toThrow(/role ID/);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
      await callAgentTool(delegate, { roleId: second.workers[0].id, task: "Test assignment." }, context);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("keeps the team attached while an assignment is running, queued, or blocked", async () => {
    const { harness, assignment, assignments } = await setup();
    const { callRpc } = harness.behavior;
    const team = makeTeam();
    try {
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      assignments.unshift(...Array.from({ length: 100 }, (_, index) => ({ ...assignment, id: `thr_done_${index}` })));

      assignment.status = "active";
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      assignment.status = "idle";
      assignment.queuedWork = "waiting";
      await expect(callRpc("agent_thread_set", { ...context, teamId: team.id })).rejects.toThrow(/unfinished assignments/);
      assignment.queuedWork = "none";
      assignment.hasPendingInteraction = true;
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      expect(await callRpc("agent_thread_get", context)).toEqual({ id: team.id, name: team.name });
      expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
      expect(harness.sdk.callsTo("threads.list").at(-1)?.[0]).toMatchObject({
        projectId, parentThreadId: rootId, originPluginId: pluginId, includeHidden: true, offset: 100,
      });

      assignment.hasPendingInteraction = false;
      expect(await callRpc("agent_thread_set", { ...context, teamId: null })).toBeNull();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("fits the complete roster and notification instructions into BB's prompt limit", async () => {
    const { harness } = await setup();
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const team = makeTeam();
    const nameSuffix = "\u0000".repeat(79);
    const fullInstructions = `Review assigned files. ${"\u0000".repeat(3973)}Done`;
    team.name = `T${nameSuffix}`;
    team.orchestrator.instructions = "x".repeat(4000);
    team.workers = Array.from({ length: 8 }, (_, index) => ({
      ...team.workers[0], id: randomUUID(), name: `${index}${nameSuffix}`, instructions: fullInstructions,
    }));

    try {
      await callRpc("agent_teams_save", { projectId, team });
      const agentTeam = await callRpc("agent_thread_prepare", { projectId, teamId: team.id }) as TeamBinding;
      const config = await resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId }, thread: { id: rootId }, project: { id: projectId }, pluginMetadata: { agentTeam },
      }));
      expect(config.instructions?.length).toBeLessThan(32768);
      expect(config.instructions).toContain("Rely on these notifications for pending assignments.");
      expect(config.instructions).toContain(`Use ${assignmentResult} with the returned thread ID only when you need to retrieve a result separately.`);
      for (const worker of team.workers) expect(config.instructions).toContain(worker.id);
      expect(config.instructions).toContain("Review assigned files.");
      expect(config.instructions).not.toContain(JSON.stringify(fullInstructions));

      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      await callAgentTool(delegate, { roleId: team.workers[7].id, task: "Review the diff." }, context);
      expect(harness.sdk.callsTo("threads.spawn")[0][0]).toMatchObject({
        input: [{ text: "Review the diff." }, { text: expect.stringContaining(fullInstructions) }],
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
