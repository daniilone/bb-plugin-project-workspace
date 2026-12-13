import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { registerAgentTeams, UsageAssignment } from "./agent-teams";
import type { AgentTeam } from "./agent-team-contract";
import { estimateApiUsage } from "./ai-api-pricing";
import { addAiUsage, emptyAiUsage, projectAiUsageRpc, type AiUsage, type AiUsageRow } from "./project-ai-usage-contract";
import { readProjectSections } from "./project-sections-server";
import { workspaceSectionId } from "./project-sections";

type Threads = BbPluginApi["sdk"]["threads"];
type ThreadResponse = Awaited<ReturnType<Threads["list"]>>[number];
type ThreadEventRow = Awaited<ReturnType<Threads["events"]["list"]>>[number];
type Counter = Extract<ThreadEventRow, { type: "thread/tokenUsage/updated" }>["data"]["tokenUsage"]["total"];
type Teams = Awaited<ReturnType<typeof registerAgentTeams>>;
const usageEvents = [
  "thread/tokenUsage/updated", "client/turn/requested", "client/thread/start",
  "client/turn/start", "turn/started", "turn/input/accepted", "provider/modelFallback",
] as const;
const pageSize = 100;
const dayMs = 86_400_000;

function counters(value: Counter): AiUsage {
  return {
    ...emptyAiUsage(),
    tokens: value.totalTokens,
    input: Math.max(value.inputTokens, value.totalTokens - value.outputTokens),
    output: value.outputTokens,
    cacheRead: value.cacheReadInputTokens ?? value.cachedInputTokens,
    cacheWrite: value.cacheWriteInputTokens ?? 0,
  };
}

function usageDelta(total: Counter, last: Counter, previous: AiUsage | undefined, fork: boolean): AiUsage {
  const current = counters(total);
  if (!previous) return fork ? counters(last) : current;
  if (current.tokens < previous.tokens) return counters(last);
  return {
    ...emptyAiUsage(),
    tokens: current.tokens - previous.tokens,
    input: Math.max(0, current.input - previous.input),
    output: Math.max(0, current.output - previous.output),
    cacheRead: Math.max(0, current.cacheRead - previous.cacheRead),
    cacheWrite: Math.max(0, current.cacheWrite - previous.cacheWrite),
  };
}

async function threadUsage(
  threads: Threads,
  thread: ThreadResponse,
  from: number,
  until: number,
  signal: AbortSignal,
) {
  const rows = new Map<string, Pick<AiUsageRow, "date" | "model"> & AiUsage>();
  const requested = new Map<string, string>();
  const turnModels = new Map<string, string | null>();
  const resolvedTurns = new Set<string>();
  let dispatchedModel: string | null = null;
  let afterSeq = 0;
  let previous: AiUsage | undefined;
  let recorded = false;
  let legacyRole: string | undefined;
  const fork = thread.originKind === "fork";

  for (;;) {
    signal.throwIfAborted();
    const page = await threads.events.list({ threadId: thread.id, signal, types: usageEvents, limit: pageSize, afterSeq });
    for (const { type, data, scope, createdAt } of page) {
      const turnId = scope.kind === "turn" ? scope.turnId : null;
      if (type === "client/turn/requested") {
        const model = data.execution.model;
        if (model) requested.set(data.requestId, model);
        if (data.target.kind === "thread-start") {
          dispatchedModel = model || dispatchedModel;
          const roleLine = data.input.find((part) => part.type === "text" && part.visibility === "agent-only");
          if (roleLine?.type === "text") {
            const name = /^Your team role is ("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")\./.exec(roleLine.text)?.[1];
            if (name) legacyRole = JSON.parse(name) as string;
          }
        }
      } else if (type === "client/thread/start" || type === "client/turn/start") {
        const model = data.request.params.model;
        if (typeof model === "string" && model) dispatchedModel = model;
      } else if (type === "turn/started" && turnId !== null) {
        turnModels.set(turnId, dispatchedModel);
      } else if (type === "turn/input/accepted" && turnId !== null && data.clientRequestId) {
        const model = requested.get(data.clientRequestId);
        if (model && !resolvedTurns.has(turnId)) {
          turnModels.set(turnId, model);
          dispatchedModel = model;
          resolvedTurns.add(turnId);
        }
      } else if (type === "provider/modelFallback") {
        dispatchedModel = data.fallbackModel;
        if (turnId !== null) {
          turnModels.set(turnId, data.fallbackModel);
          resolvedTurns.add(turnId);
        }
      } else if (type === "thread/tokenUsage/updated") {
        const { total, last } = data.tokenUsage;
        const delta = usageDelta(total, last, previous, fork);
        previous = counters(total);
        // A fork can carry over events and counters from the source thread.
        if (fork && createdAt < thread.createdAt) continue;
        if (delta.tokens <= 0) continue;
        recorded = true;
        if (createdAt < from || createdAt >= until) continue;
        const model = turnId !== null ? turnModels.get(turnId) ?? dispatchedModel : dispatchedModel;
        estimateApiUsage(thread.providerId, model, delta);
        const date = new Date(createdAt).toISOString().slice(0, 10);
        const key = JSON.stringify([date, model]);
        const row = rows.get(key) ?? { date, model, ...emptyAiUsage() };
        addAiUsage(row, delta);
        rows.set(key, row);
      }
    }
    if (page.length < pageSize) return { rows, recorded, legacyRole };
    afterSeq = page[page.length - 1].seq;
  }
}

export function registerProjectAiUsage(bb: BbPluginApi, teams: Teams) {
  const { projects, threads, threadSections } = bb.sdk;
  bb.rpc.register(projectAiUsageRpc, {
    async project_ai_usage({ projectId, from, through }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      const start = from === null ? -Infinity : Date.parse(from);
      const end = through === null ? Infinity : Date.parse(through) + dayMs;
      const [sections, legacySections, configuredTeams, configuredCoordinators] = await Promise.all([
        readProjectSections(bb, projectId), threadSections.list({ signal }), teams.listTeams(projectId),
        teams.listOrchestrators(projectId),
      ]);
      const groups = new Map(legacySections.flatMap(({ id, name }) => {
        const override = sections.legacyNames[id];
        return override === null ? [] : [[id, override ?? name] as const];
      }));
      for (const { id, name } of sections.sections) groups.set(id, name);

      const projectThreads = new Map<string, ThreadResponse>();
      for (const archived of [false, true]) {
        for (let offset = 0; ; offset += pageSize) {
          signal.throwIfAborted();
          const page = await threads.list({ projectId, archived, includeHidden: true, limit: pageSize, offset, signal });
          for (const thread of page) {
            if (thread.projectId === projectId && thread.deletedAt === null) projectThreads.set(thread.id, thread);
          }
          if (page.length < pageSize) break;
        }
      }

      const metadata = new Map<string, unknown>();
      const ids = [...projectThreads.keys()];
      for (let offset = 0; offset < ids.length; offset += 200) {
        signal.throwIfAborted();
        const batch = await threads.experimental_listPluginMetadata({ threadIds: ids.slice(offset, offset + 200), signal });
        for (const row of batch.threads) metadata.set(row.threadId, row.metadata);
      }
      const bindings = new Map<string, AgentTeam>();
      const coordinatorBindings = new Map<string, { id: string; name: string }>();
      const delegated = new Map<string, UsageAssignment>();
      for (const thread of projectThreads.values()) {
        if (!metadata.has(thread.id)) continue;
        const allowLaunch = thread.originKind !== "fork" && thread.originPluginId === bb.pluginId;
        const team = await teams.teamFromMetadata(metadata.get(thread.id), thread.id, projectId, allowLaunch);
        if (team !== null) bindings.set(thread.id, team);
        const coordinator = teams.orchestratorFromMetadata(metadata.get(thread.id), thread.id, projectId, allowLaunch);
        if (coordinator !== null) coordinatorBindings.set(thread.id, coordinator);
        if (allowLaunch && thread.parentThreadId !== null) {
          const assignment = teams.readAssignment(metadata.get(thread.id), projectId, thread.parentThreadId);
          if (assignment !== null) delegated.set(thread.id, assignment);
        }
      }

      const coordinatorFor = (thread: ThreadResponse) => {
        const seen = new Set<string>();
        let current: ThreadResponse | undefined = thread;
        while (current && !seen.has(current.id)) {
          const assignment = delegated.get(current.id);
          const coordinator = assignment?.coordinator ?? coordinatorBindings.get(current.id);
          if (coordinator) return coordinator;
          if (!assignment || current.parentThreadId === null) break;
          seen.add(current.id);
          current = projectThreads.get(current.parentThreadId);
        }
        return null;
      };

      const groupFor = (thread: ThreadResponse) => {
        const seen = new Set<string>();
        let current: ThreadResponse | undefined = thread;
        while (current && !seen.has(current.id)) {
          seen.add(current.id);
          const id = workspaceSectionId(sections, current);
          if (id !== null) return groups.has(id) ? id : null;
          if (Object.hasOwn(sections.assignments, current.id) || current.parentThreadId === null) return null;
          current = projectThreads.get(current.parentThreadId);
        }
        return null;
      };

      const reportTeams = new Map<string, { id: string; name: string; members: Map<string, string> }>();
      for (const { id, name, orchestrator, workers } of configuredTeams) {
        reportTeams.set(id, { id, name, members: new Map([orchestrator, ...workers].map((role) => [role.id, role.name])) });
      }
      const reportCoordinators = new Map(configuredCoordinators.map(({ id, name }) => [id, name]));
      const rows = new Map<string, AiUsageRow>();
      const usedGroups = new Set(sections.sections.map(({ id }) => id));
      let threadsWithoutUsage = 0;
      const pending = [...projectThreads.values()].filter((thread) => thread.createdAt < end).values();

      async function collect() {
        for (const thread of pending) {
          const group = groupFor(thread);
          if (group !== null) usedGroups.add(group);
          const { rows: usage, recorded, legacyRole } = await threadUsage(threads, thread, start, end, signal);
          if (!recorded) threadsWithoutUsage++;
          const bound = bindings.get(thread.id);
          let assignment: UsageAssignment | null = bound ? { team: bound, member: bound.orchestrator } : null;
          if (!assignment && thread.originPluginId === bb.pluginId && thread.originKind !== "fork" && thread.parentThreadId !== null) {
            assignment = delegated.get(thread.id) ?? null;
            const parent = bindings.get(thread.parentThreadId);
            if (!assignment && parent && legacyRole !== undefined) {
              assignment = { team: parent, member: parent.workers.find(({ name }) => name === legacyRole) ?? null };
            }
          }
          if (assignment) {
            const { team, member } = assignment;
            const entry = reportTeams.get(team.id) ?? { id: team.id, name: team.name, members: new Map<string, string>() };
            if (member && !entry.members.has(member.id)) entry.members.set(member.id, member.name);
            reportTeams.set(team.id, entry);
          }
          const coordinator = coordinatorFor(thread);
          if (coordinator && usage.size > 0 && !reportCoordinators.has(coordinator.id)) {
            reportCoordinators.set(coordinator.id, coordinator.name);
          }
          for (const sample of usage.values()) {
            const dimensions = {
              date: sample.date, provider: thread.providerId, model: sample.model, group,
              team: assignment?.team.id ?? null, member: assignment?.member?.id ?? null,
              coordinator: coordinator?.id ?? null,
            };
            const key = JSON.stringify(dimensions);
            const row = rows.get(key) ?? { ...dimensions, ...emptyAiUsage() };
            addAiUsage(row, sample);
            rows.set(key, row);
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(6, projectThreads.size) }, collect));
      return {
        rows: [...rows.values()],
        groups: [...usedGroups].map((id) => ({ id, name: groups.get(id)! })).sort((a, b) => a.name.localeCompare(b.name)),
        teams: [...reportTeams.values()].map(({ id, name, members }) => ({
          id, name, members: [...members].map(([id, name]) => ({ id, name })),
        })).sort((a, b) => a.name.localeCompare(b.name)),
        coordinators: [...reportCoordinators].map(([id, name]) => ({ id, name })),
        threadsWithoutUsage,
      };
    },
  });
}
