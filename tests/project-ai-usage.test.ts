import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { expect, it, vi } from "vitest";
import type { MainOrchestrator } from "../lib/agent-team-contract";
import { registerProjectAiUsage } from "../lib/project-ai-usage";
import { projectAiUsageRpc } from "../lib/project-ai-usage-contract";
import { parseWorkspaceRoute, projectViewPath } from "../components/workspace-route";

it("reports project usage across event pages without double counting totals or inherited fork history", async () => {
  const projectId = "proj_usage";
  const start = Date.parse("2026-12-10");
  const end = Date.parse("2026-12-11");
  const root = makeThreadResponse({ id: "thr_root", projectId, providerId: "codex", sectionId: "section_review", createdAt: start });
  const child = makeThreadResponse({
    id: "thr_child", projectId, providerId: "claude-code", parentThreadId: root.id, originPluginId: "project-workspace",
    archivedAt: end, createdAt: start,
  });
  const fork = makeThreadResponse({ id: "thr_fork", projectId, providerId: "codex", createdAt: end, originKind: "fork" });
  const outsideProject = makeThreadResponse({ id: "thr_other", projectId: "proj_other" });
  const coordinator: MainOrchestrator = {
    id: "coordinator", name: "Original name", instructions: "", teamIds: [],
    execution: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "" },
  };
  const scope = (turnId: string) => ({ kind: "turn", turnId });
  const event = (seq: number, createdAt: number, type: string, data: unknown, turnId = "turn") => ({
    id: String(seq), seq, type, createdAt, scope: scope(turnId), data,
  });
  const value = (input: number, output: number, cache: number) => ({
    inputTokens: input, outputTokens: output, cachedInputTokens: cache, totalTokens: input + output,
    reasoningOutputTokens: 0,
  });
  const tokenEvent = (seq: number, at: number, total: ReturnType<typeof value>, last = total) =>
    event(seq, at, "thread/tokenUsage/updated", { tokenUsage: { total, last, modelContextWindow: null } });
  const modelEvent = (seq: number, at: number, model: string) =>
    event(seq, at, "client/turn/requested", { requestId: "req", execution: { model }, target: { kind: "thread-start" }, input: [] });
  const rootEvents = [
    modelEvent(1, start, "gpt-6.2-sol"),
    tokenEvent(2, start, value(100, 10, 0)),
    ...Array.from({ length: 98 }, (_, index) => tokenEvent(index + 3, start, value(100, 10, 0))),
    tokenEvent(101, end, value(150, 15, 20), value(50, 5, 20)),
    event(102, end, "provider/modelFallback", { fallbackModel: "gpt-5.3-codex" }),
    tokenEvent(103, end, value(230, 25, 30), value(80, 10, 10)),
  ];
  const assignment = { team: { id: "team", name: "Team" }, member: { id: "worker", name: "Worker" } };
  const readEvents = vi.fn(async ({ threadId, afterSeq = 0 }: { threadId: string; afterSeq?: number | string }) => {
    const data = threadId === root.id ? rootEvents : threadId === child.id ? [
      modelEvent(1, end, "claude-sonnet-4-6"), tokenEvent(2, end, value(20, 2, 0)),
    ] : [
      modelEvent(1, start, "gpt-6.2-sol"), tokenEvent(2, start, value(100, 10, 0)),
      tokenEvent(3, end, value(110, 11, 0), value(10, 1, 0)),
    ];
    return data.filter(({ seq }) => seq > Number(afterSeq)).slice(0, 100);
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "project-workspace",
    sdk: {
      projects: { get: async () => ({ id: projectId }) },
      threadSections: { list: async () => [{ id: "section_review", name: "Review" }] },
      threads: {
        list: async ({ archived }) => archived ? [child] : [root, fork, outsideProject],
        experimental_listPluginMetadata: async () => ({ threads: [
          { threadId: root.id, metadata: { coordinator } }, { threadId: child.id, metadata: { isAssignment: true } },
        ] }),
        events: { list: readEvents as unknown as BbPluginApi["sdk"]["threads"]["events"]["list"] },
      },
    },
  });
  let childAssignment = assignment as typeof assignment & { coordinator?: { id: string; name: string } };
  try {
    registerProjectAiUsage(bb, {
      listTeams: async () => [],
      teamFromMetadata: async () => null,
      listOrchestrators: async () => [{ ...coordinator, name: "Current name" }],
      orchestratorFromMetadata: (_metadata, threadId) => threadId === root.id ? coordinator : null,
      readAssignment: (metadata) => metadata ? childAssignment : null,
    });
    const report = await harness.behavior.callRpc("project_ai_usage", { projectId, from: "2026-12-11", through: "2026-12-11" });
    expect(report).toMatchObject({
      groups: [{ id: "section_review", name: "Review" }],
      coordinators: [{ id: coordinator.id, name: "Current name" }],
      teams: [{ id: assignment.team.id, name: assignment.team.name, members: [assignment.member] }],
      rows: expect.arrayContaining([
        expect.objectContaining({ provider: "codex", model: "gpt-6.2-sol", group: "section_review", coordinator: coordinator.id, tokens: 55, cacheRead: 20 }),
        expect.objectContaining({ provider: "codex", model: "gpt-5.3-codex", group: "section_review", tokens: 90 }),
        expect.objectContaining({ provider: "claude-code", model: "claude-sonnet-4-6", team: "team", member: "worker", group: "section_review", coordinator: coordinator.id, tokens: 22 }),
        expect.objectContaining({ provider: "codex", model: "gpt-6.2-sol", group: null, coordinator: null, tokens: 11 }),
      ]),
      threadsWithoutUsage: 0,
    });
    const { rows } = projectAiUsageRpc.project_ai_usage.output.parse(report);
    expect(rows.reduce((total, { tokens }) => total + tokens, 0)).toBe(178);
    expect(readEvents).toHaveBeenCalledWith(expect.objectContaining({ threadId: root.id, afterSeq: 100 }));
    expect(readEvents).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: outsideProject.id }));
    const original = { id: "original-coordinator", name: "Original coordinator" };
    childAssignment = { ...assignment, coordinator: original };
    const historicalReport = projectAiUsageRpc.project_ai_usage.output.parse(await harness.behavior.callRpc(
      "project_ai_usage", { projectId, from: "2026-12-11", through: "2026-12-11" },
    ));
    expect(historicalReport.coordinators).toContainEqual(original);
    expect(historicalReport.rows.find(({ member }) => member === "worker")?.coordinator).toBe(original.id);
    expect(parseWorkspaceRoute(projectViewPath(projectId, "ai-usage"))).toMatchObject({ id: projectId, view: "ai-usage" });
  } finally {
    await harness.lifecycle.dispose();
  }
});
