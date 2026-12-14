// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { expect, it, vi } from "vitest";
import { ProjectAgents } from "../components/project-agents";
import { ProjectThreads } from "../components/project-threads";
import { agentThreadLaunchRpc } from "../lib/agent-thread-launch";
import { agentTeamRpc, ORCHESTRATOR_UNAVAILABLE, type AgentTeam, type MainOrchestrator, type ThreadBadges } from "../lib/agent-team-contract";
import { PROJECT_SECTIONS_ROUTE, type ProjectSections, type SectionAction } from "../lib/project-sections";

function thread(id: string, projectId: string, displayTitle: string, sectionId: string | null = null) {
  return {
    id, projectId, displayTitle, sectionId, providerId: "codex", isArchived: false, isHidden: false, isPinned: false,
    parentThreadId: null, status: "idle", runtimeStatus: "idle",
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    hasPendingInteraction: false, queuedWork: "none", indicator: "none", indicatorLabel: null,
  } as PluginSidebarThread;
}

it("keeps a single team panel when switching between ready and loading threads", async () => {
  const projectId = "proj_one";
  const first = "thr_first";
  const second = "thr_loading";
  const child = "thr_worker";
  const team = { id: "c2c74859-6667-4955-9d8e-1cc6e9792496", name: "Build and review" };
  const save = vi.fn()
    .mockRejectedValueOnce(new Error("Could not save profile"))
    .mockResolvedValueOnce(null);
  const consoleError = vi.spyOn(console, "error");
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const slot = renderSlot({ component: ProjectThreads }, { projectId, initialThread: first }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: () => [], agent_orchestrators_list: () => [], agent_thread_get: () => team, agent_thread_set: save },
    threads: {
      [first]: { status: "ready", thread: { ...makeThreadResponse({ id: first, projectId }), workEnvironmentIds: [] } },
      [second]: { status: "loading", thread: null },
      [child]: { status: "ready", thread: { ...makeThreadResponse({ id: child, projectId, parentThreadId: first }), workEnvironmentIds: [] } },
    },
    sidebarThreads: { threads: [
      { ...thread(child, projectId, "Worker thread"), parentThreadId: first },
      thread(first, projectId, "First thread"),
      thread(second, projectId, "Loading thread"),
    ] },
  });

  try {
    await screen.findByRole("button", { name: /Orchestrator Build and review/ });
    expect(screen.getAllByRole("button", { name: /^Orchestrator / })).toHaveLength(1);
    expect(screen.queryByText("Assignments")).toBeNull();
    const list = within(screen.getByLabelText("Active threads"));
    const worker = list.getByRole("button", { name: "Worker thread" });
    expect(worker.parentElement?.style.marginInlineStart).toBe("16px");
    expect(list.getByRole("button", { name: "First thread" }).compareDocumentPosition(worker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(list.getByRole("button", { name: "Collapse First thread threads" }));
    expect(list.queryByRole("button", { name: "Worker thread" })).toBeNull();
    fireEvent.click(list.getByRole("button", { name: "Expand First thread threads" }));

    const info = screen.getByRole("button", { name: "Thread info" });
    fireEvent.click(info);
    expect(screen.getByRole("region", { name: "Thread info" }).getAttribute("data-thread-id")).toBe(first);
    fireEvent.click(list.getByRole("button", { name: "Worker thread" }));
    expect(screen.getByRole("region", { name: "Thread info" }).getAttribute("data-thread-id")).toBe(child);
    fireEvent.click(screen.getByRole("button", { name: "Open in BB" }));
    expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ threadId: child }));
    fireEvent.click(info);
    expect(screen.queryByRole("region", { name: "Thread info" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Loading thread" }));
    expect(screen.queryByRole("button", { name: /^Orchestrator / })).toBeNull();
    expect(screen.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe(second);

    fireEvent.click(screen.getByRole("button", { name: "First thread" }));
    await screen.findByRole("button", { name: /Orchestrator Build and review/ });
    expect(screen.getAllByRole("button", { name: /^Orchestrator / })).toHaveLength(1);
    expect(screen.getAllByTestId("bb-thread-chat")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Orchestrator Build and review/ }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "No profile" }));
    const apply = dialog.getByRole("button", { name: "Apply selection" });
    fireEvent.click(apply);
    expect((await dialog.findByRole("alert")).textContent).toContain("Could not save profile");
    fireEvent.click(apply);
    await screen.findByRole("button", { name: "Orchestrator No profile" });
    expect(save.mock.calls).toEqual([
      [{ projectId, threadId: first, teamId: null }],
      [{ projectId, threadId: first, teamId: null }],
    ]);
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain("same key");
  } finally {
    slot.lifecycle.unmount();
    consoleError.mockRestore();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("opens the shared dialogue from a worker thread and loads older messages", async () => {
  const projectId = "proj_chat";
  const leadId = "thr_team_lead";
  const workerId = "thr_team_worker";
  const time = "2026-01-01T10:00:00.000Z";
  const latest = {
    name: "Build and review", teamId: "c2c74859-6667-4955-9d8e-1cc6e9792496", threadId: leadId,
    messages: [{ id: 2, author: "Reviewer", kind: "result" as const, threadId: workerId, text: "Checks passed.", recipient: null, time }],
    nextBefore: 2,
  };
  const chat = vi.fn((input: unknown) => agentTeamRpc.agent_team_chat.input.parse(input).before ? {
    ...latest,
    messages: [{ id: 1, author: "Team lead", kind: "message" as const, threadId: leadId, text: "Review the API changes.", recipient: null, time }],
    nextBefore: null,
  } : latest);
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const slot = renderSlot({ component: ProjectThreads }, { projectId, initialThread: workerId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: () => [], agent_orchestrators_list: () => [], agent_thread_get: () => null, agent_team_chat: chat },
    threads: {
      [workerId]: { status: "ready", thread: { ...makeThreadResponse({ id: workerId, projectId, parentThreadId: leadId }), workEnvironmentIds: [] } },
    },
    sidebarThreads: { threads: [thread(leadId, projectId, "Team lead"), { ...thread(workerId, projectId, "Reviewer"), parentThreadId: leadId }] },
  });

  try {
    fireEvent.click(await screen.findByRole("button", { name: "Team chat" }));
    const discussion = within(screen.getByRole("region", { name: "Team chat" }));
    expect(discussion.getByText("Checks passed.")).toBeTruthy();
    fireEvent.click(discussion.getByRole("button", { name: "Load older messages" }));
    await discussion.findByText("Review the API changes.");
    expect(discussion.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("Review the API changes."),
      expect.stringContaining("Checks passed."),
    ]);
    fireEvent.click(discussion.getByRole("button", { name: "Open team lead" }));
    expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ threadId: leadId }));
    fireEvent.click(screen.getByRole("button", { name: "Thread" }));
    expect(screen.queryByRole("region", { name: "Team chat" })).toBeNull();
    expect(screen.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe(workerId);
  } finally {
    slot.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("shows profile and agent badges and connects children at each visible level", async () => {
  const projectId = "proj_badges";
  const readModel = vi.fn(() => "last-codex-model");
  const badges: Record<string, ThreadBadges> = {
    thr_root: { profile: { kind: "orchestrator", name: "Доставка", detail: "coordinator-model", color: "#fafafa" } },
    thr_team: {
      profile: { kind: "team", name: "Разработка", detail: "Руководитель", color: "#115599" },
      agent: { name: "Руководитель", team: "Разработка", role: "Team lead", model: "lead-model" },
    },
    thr_agent: {
      topic: "Проверить экспорт",
      agent: { name: "Проверка", team: "Разработка", role: "Worker", model: "review-model" },
    },
  };
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const slot = renderSlot({ component: ProjectThreads }, { projectId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: {
      agent_teams_list: () => [],
      agent_orchestrators_list: () => [],
      agent_thread_last_model: readModel,
      agent_thread_badges: (input) => {
        const { keys } = input as { keys: string[] };
        return Object.fromEntries(keys.map((id) => [id, badges[id] ?? null]));
      },
    },
    sidebarThreads: { threads: [
      thread("thr_root", projectId, "Coordinator thread"),
      {
        ...thread("thr_team", projectId, "Team thread"),
        parentThreadId: "thr_root", status: "active", runtimeStatus: "active", indicator: "runtime",
      },
      { ...thread("thr_agent", projectId, "Проверка"), parentThreadId: "thr_team" },
      { ...thread("thr_sibling", projectId, "Sibling thread"), parentThreadId: "thr_root" },
      thread("thr_plain", projectId, "Plain thread"),
    ] },
  });

  try {
    const list = within(screen.getByLabelText("Active threads"));
    const root = list.getByRole("button", { name: "Coordinator thread" });
    const team = list.getByRole("button", { name: "Team thread" });
    const agent = await list.findByRole("button", { name: "Проверить экспорт" });
    const sibling = list.getByRole("button", { name: "Sibling thread" });
    const plain = list.getByRole("button", { name: "Plain thread" });
    const badge = (row: HTMLElement, kind: string) => row.querySelector<HTMLElement>(`[data-thread-badge="${kind}"]`);
    const guides = (row: HTMLElement) => Array.from(
      row.parentElement!.querySelectorAll<HTMLElement>("[data-thread-guide]"),
      (guide) => guide.dataset.threadGuide,
    );

    await waitFor(() => expect(badge(root, "orchestrator")?.textContent).toBe("Д"));
    const coordinatorOutline = badge(root, "orchestrator")?.querySelector("svg");
    const teamOutline = badge(team, "team")?.querySelector("svg");
    const agentOutline = badge(agent, "agent")?.querySelector("svg");
    for (const outline of [coordinatorOutline, teamOutline, agentOutline]) {
      expect(outline?.getAttribute("fill")).toBe("none");
      expect(outline?.getAttribute("stroke-width")).toBe("2");
    }
    expect(coordinatorOutline?.querySelector("polygon")?.getAttribute("points")?.split(" ")).toHaveLength(8);
    expect(coordinatorOutline?.style.getPropertyValue("--thread-badge-color")).toBe("#fafafa");
    expect(teamOutline?.querySelector("polygon")?.getAttribute("points")?.split(" ")).toHaveLength(6);
    expect(teamOutline?.style.getPropertyValue("--thread-badge-color")).toBe("#115599");
    expect(badge(team, "team")?.textContent).toBe("Р");
    expect(badge(team, "agent")).toBeNull();
    expect(agentOutline?.querySelector("circle")).not.toBeNull();
    expect(agentOutline?.style.getPropertyValue("--thread-badge-color")).toBe("#694983");
    const chevron = list.getByRole("button", { name: "Collapse Team thread threads" });
    expect(chevron.nextElementSibling).toBe(team);
    const status = team.querySelector('[data-thread-status-glyph="runtime"]');
    expect(status?.parentElement).toBe(team.lastElementChild);
    expect(team.lastElementChild?.previousElementSibling).toBe(badge(team, "team")?.parentElement?.nextElementSibling);
    expect(team.nextElementSibling?.contains(list.getByRole("button", { name: "Actions for Team thread" }))).toBe(true);
    expect(team.getAttribute("aria-description")).toContain("Thread working");
    expect(sibling.children).toHaveLength(team.children.length);
    expect(sibling.lastElementChild?.childElementCount).toBe(0);
    expect(badge(agent, "agent")?.textContent).toBe("П");
    expect(agent.getAttribute("aria-description")).toBe("Worker: Проверка. Team: Разработка. Role: Worker. Model: review-model");
    expect(plain.querySelector("[data-thread-badge]")).toBeNull();
    expect(readModel).not.toHaveBeenCalled();

    const tooltips = [
      { icon: badge(root, "orchestrator"), fields: [["Coordinator", "Доставка"], ["Model", "coordinator-model"]] },
      { icon: badge(team, "team"), fields: [["Team", "Разработка"], ["Team lead", "Руководитель"], ["Model", "lead-model"]] },
      { icon: badge(agent, "agent"), fields: [["Worker", "Проверка"], ["Team", "Разработка"], ["Role", "Worker"], ["Model", "review-model"]] },
    ];
    for (const { icon, fields } of tooltips) {
      fireEvent.pointerMove(icon!, { pointerType: "mouse" });
      const tooltip = await screen.findByRole("tooltip");
      const values = Array.from(tooltip.querySelectorAll("strong"));
      expect(values.map((value) => value.textContent)).toEqual(fields.map(([, value]) => value));
      expect(values.map((value) => value.parentElement?.textContent)).toEqual(fields.map(([label, value]) => `${label}: ${value}`));
      fireEvent.keyDown(document, { key: "Escape" });
    }

    fireEvent.focus(plain);
    await waitFor(() => expect(plain.getAttribute("aria-description")).toContain("Last used model last-codex-model"));
    expect(readModel).toHaveBeenCalledWith({ projectId, threadId: "thr_plain" });
    fireEvent.pointerMove(plain.firstElementChild!, { pointerType: "mouse" });
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toContain("Last used model last-codex-model"));

    expect(guides(root)).toEqual([]);
    expect(guides(team)).toEqual(["0"]);
    expect(guides(agent)).toEqual(["0", "1"]);
    expect(guides(sibling)).toEqual(["0"]);
    expect(guides(plain)).toEqual([]);
    fireEvent.click(chevron);
    expect(list.queryByRole("button", { name: "Проверить экспорт" })).toBeNull();
    expect(guides(sibling)).toEqual(["0"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter threads by title" }), { target: { value: "экспорт" } });
    expect(guides(await list.findByRole("button", { name: "Проверить экспорт" }))).toEqual([]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter threads by title" }), { target: { value: "Sibling" } });
    expect(guides(list.getByRole("button", { name: "Sibling thread" }))).toEqual([]);
  } finally {
    slot.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("links to the Orchestrator repository when the plugin is unavailable", async () => {
  const slot = renderSlot({ component: ProjectAgents }, { projectId: "proj_one" }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: () => { throw new Error(ORCHESTRATOR_UNAVAILABLE); } },
  });
  try {
    const link = await screen.findByRole("link", { name: "Install Orchestrator" });
    expect(link.getAttribute("href")).toBe("https://github.com/daniilone/bb-plugin-orchestrator");
  } finally {
    slot.lifecycle.unmount();
  }
});

it("starts an ordinary thread when Orchestrator is unavailable", async () => {
  const projectId = "proj_one";
  const spawn = vi.fn(async () => ({ id: "thr_local" } as never));
  const unavailable = () => { throw new Error(`HTTP 404: ${ORCHESTRATOR_UNAVAILABLE}`); };
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const slot = renderSlot({ component: ProjectThreads }, { projectId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: unavailable, agent_orchestrators_list: unavailable },
    sdk: { threads: { spawn } },
  });
  try {
    await waitFor(() => expect(screen.queryByRole("group", { name: "Orchestrator" })).toBeNull());
    fireEvent.change(screen.getByTestId("bb-new-thread-composer-input"), { target: { value: "Start work" } });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    await waitFor(() => expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId })));
  } finally {
    slot.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("passes the selected team through the regular thread composer", async () => {
  const projectId = "proj_one";
  const role = {
    name: "Coordinator",
    instructions: "Inspect the changes before sending a review.",
    execution: { providerId: "codex", model: "orchestrator-model", reasoningLevel: "high" },
  };
  const team: AgentTeam = {
    id: "c2c74859-6667-4955-9d8e-1cc6e9792496",
    name: "Build and review",
    orchestrator: { ...role, id: "1760a865-9fab-4d9d-9f35-0fa95347c78d" },
    workers: [{ ...role, name: "Reviewer", id: "33992717-0d8c-4368-8cf0-8010ec58b2b2" }],
  };
  const spawn = vi.fn(() => ({ id: "thr_created" }));
  const localSpawn = vi.fn(async () => ({ id: "thr_local" } as never));
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const slot = renderSlot({ component: ProjectThreads }, { projectId }, {
    experimental_rpcContract: { ...agentTeamRpc, ...agentThreadLaunchRpc },
    rpc: { agent_teams_list: () => [team], agent_orchestrators_list: () => [], agent_thread_spawn: spawn },
    sdk: { threads: { spawn: localSpawn } },
  });

  try {
    const picker = within(screen.getByRole("group", { name: "Orchestrator" }));
    const teamOption = await picker.findByRole<HTMLInputElement>("radio", { name: team.name });
    const noProfile = picker.getByRole<HTMLInputElement>("radio", { name: "No profile" });
    expect(noProfile.checked).toBe(true);
    const prompt = screen.getByTestId<HTMLInputElement>("bb-new-thread-composer-input");
    fireEvent.change(prompt, { target: { value: "Start work" } });
    fireEvent.click(teamOption);
    expect(teamOption.checked).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    const instructions = picker.getByText("Instructions for Reviewer");
    expect(instructions.closest("details")?.open).toBe(false);
    fireEvent.click(instructions);
    expect(instructions.closest("details")?.open).toBe(true);
    expect(picker.getAllByText("orchestrator-model")).toHaveLength(2);

    fireEvent.click(noProfile);
    expect(noProfile.checked).toBe(true);
    expect(picker.queryByText("Instructions for Reviewer")).toBeNull();
    fireEvent.click(teamOption);
    expect(prompt.value).toBe("Start work");
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    await waitFor(() => expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request: expect.objectContaining({ projectId, providerId: "codex", model: "orchestrator-model" }),
      profile: { kind: "team", id: team.id },
    })));
    expect(localSpawn).not.toHaveBeenCalled();
  } finally {
    slot.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("saves separate team and worker colors and restores defaults", async () => {
  const projectId = "proj_colors";
  const execution = { providerId: "codex", model: "codex-model", reasoningLevel: "" };
  const save = vi.fn((input: unknown) => (input as { team: AgentTeam }).team);
  const slot = renderSlot({ component: ProjectAgents }, { projectId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: () => [], agent_teams_save: save },
    sdk: { projects: { newThreadExecution: async () => execution } },
  });
  try {
    fireEvent.click(await screen.findByRole("button", { name: "Start blank" }));
    await screen.findAllByTestId("bb-provider-model-picker");
    fireEvent.change(screen.getByLabelText("Team name"), { target: { value: "QA" } });
    const worker = within(screen.getByRole("group", { name: "Worker 1" }));
    fireEvent.change(worker.getByLabelText("Role name"), { target: { value: "Reviewer" } });
    const [teamColor, workerColor] = screen.getAllByLabelText("Badge color") as HTMLInputElement[];
    expect(teamColor.value).toBe("#245a46");
    expect(workerColor.value).toBe("#694983");
    fireEvent.change(teamColor, { target: { value: "#1a573f" } });
    fireEvent.change(workerColor, { target: { value: "#51346d" } });
    fireEvent.click(worker.getByRole("button", { name: "Use default color" }));
    expect(workerColor.value).toBe("#694983");
    fireEvent.change(workerColor, { target: { value: "#8052ac" } });
    fireEvent.click(screen.getByRole("button", { name: "Save team" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      team: expect.objectContaining({ badgeColor: "#1a573f", workers: [expect.objectContaining({ badgeColor: "#8052ac" })] }),
    })));
  } finally {
    slot.lifecycle.unmount();
  }
});

const templateContexts = [
  { page: "project settings", scope: "project", projectId: "proj_template" },
  { page: "global library inside a project", scope: "global", projectId: "proj_template" },
  { page: "standalone global library", scope: "global", projectId: undefined },
] as const;

it.each(templateContexts.flatMap((context) => ["New team", "Add standard team"].map((button) => ({ ...context, button }))))(
  "prefills and saves a team from $button in $page",
  async ({ scope, button, projectId }) => {
    const projectExecution = { providerId: "codex", model: "project-model", reasoningLevel: "" };
    const save = vi.fn(({ team }: { team: AgentTeam }) => scope === "global" ? { ...team, scope } : team);
    const slot = renderSlot({ component: ProjectAgents }, { projectId }, {
      experimental_rpcContract: agentTeamRpc,
      rpc: { agent_teams_list: () => [], agent_orchestrators_list: () => [], agent_teams_save: (input) => save(input as { team: AgentTeam }) },
      sdk: {
        projects: { newThreadExecution: async () => projectExecution },
        providers: {
          list: async () => [{ id: "codex", available: true, capabilities: { modelCatalogScope: "host" } }] as never,
          models: async () => ({ models: [{ isDefault: true, model: "default-model", defaultReasoningEffort: "medium" }] }) as never,
        },
      },
    });
    try {
      if (scope === "global" && projectId) fireEvent.click(screen.getByRole("button", { name: "Global library" }));
      if (button === "Add standard team") {
        fireEvent.click(screen.getByRole("button", { name: "Coordinators" }));
        fireEvent.click(await screen.findByRole("button", { name: "New coordinator" }));
      }
      fireEvent.click(await screen.findByRole("button", { name: button }));
      expect((screen.getByLabelText("Team name") as HTMLInputElement).value).toBe("Software delivery");
      await waitFor(() => expect(screen.getAllByTestId("bb-provider-model-picker")).toHaveLength(8));
      fireEvent.click(screen.getByRole("button", { name: "Save team" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      const [input] = save.mock.calls[0];
      expect(input).toMatchObject({ scope, team: { name: "Software delivery" } });
      if (projectId) expect(input).toHaveProperty("projectId", projectId);
      else expect(input).not.toHaveProperty("projectId");
      const roles = [input.team.orchestrator, ...input.team.workers];
      expect(roles).toEqual([
        ["Team lead", /acceptance criteria/],
        ["Requirements analyst", /affected users and workflows/],
        ["Technical planner", /implementation plan/],
        ["Implementer", /assigned changes/],
        ["Test engineer", /regression cases/],
        ["Code reviewer", /affected callers/],
        ["UX and accessibility reviewer", /keyboard access/],
        ["Technical writer", /verified behavior/],
      ].map(([name, instructions]) => expect.objectContaining({
        name,
        instructions: expect.stringMatching(instructions),
        execution: scope === "project" ? projectExecution : { providerId: "codex", model: "default-model", reasoningLevel: "medium" },
      })));
      expect(new Set(roles.map(({ id }) => id)).size).toBe(roles.length);
    } finally {
      slot.lifecycle.unmount();
    }
  },
);

it("preserves the standard team roster and customized roles when changing scope", async () => {
  const execution = { providerId: "codex", model: "test-model", reasoningLevel: "" };
  const slot = renderSlot({ component: ProjectAgents }, { projectId: "proj_scope" }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: { agent_teams_list: () => [] },
    sdk: {
      projects: { newThreadExecution: async () => execution },
      providers: {
        list: async () => [{ id: "codex", available: true, capabilities: { modelCatalogScope: "host" } }] as never,
        models: async () => ({ models: [{ isDefault: true, model: "test-model", defaultReasoningEffort: "medium" }] }) as never,
      },
    },
  });
  try {
    fireEvent.click(await screen.findByRole("button", { name: "New team" }));
    const scope = screen.getByLabelText("Save in");
    const workers = screen.getAllByRole("group", { name: /^Worker / });
    expect(workers).toHaveLength(7);
    const worker = within(workers[0]);
    fireEvent.change(screen.getByLabelText("Team name"), { target: { value: "Release team" } });
    fireEvent.change(worker.getByLabelText("Instructions"), { target: { value: "Plan the release." } });
    for (const target of ["global", "project"]) {
      fireEvent.change(scope, { target: { value: target } });
      await waitFor(() => expect(screen.getAllByTestId("bb-provider-model-picker")).toHaveLength(8));
      expect(screen.getAllByRole("group", { name: /^Worker / })).toEqual(workers);
      expect(screen.getByLabelText("Team name")).toHaveProperty("value", "Release team");
      expect(worker.getByLabelText("Instructions")).toHaveProperty("value", "Plan the release.");
    }
  } finally {
    slot.lifecycle.unmount();
  }
});

it("duplicates a project coordinator into the global library with a copy of its project team", async () => {
  const projectId = "proj_copy";
  const execution = { providerId: "codex", model: "test-model", reasoningLevel: "" };
  const makeRole = (name: string) => ({ id: crypto.randomUUID(), name, instructions: "Review changes.", execution });
  const original = { id: crypto.randomUUID(), name: "Review staff", orchestrator: makeRole("Lead"), workers: [makeRole("Reviewer")] };
  const coordinator = { ...makeRole("QA coordinator"), teamIds: [original.id] };
  const teamSave = vi.fn(({ team }: { team: AgentTeam }) => ({ ...team, scope: "global" as const }));
  const coordinatorSave = vi.fn(({ orchestrator }: { orchestrator: MainOrchestrator }) => ({ ...orchestrator, scope: "global" as const }));
  const slot = renderSlot({ component: ProjectAgents }, { projectId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc: {
      agent_teams_list: () => [original],
      agent_orchestrators_list: () => [coordinator],
      agent_teams_save: (input) => teamSave(input as { team: AgentTeam }),
      agent_orchestrators_save: (input) => coordinatorSave(input as { orchestrator: MainOrchestrator }),
    },
    sdk: { projects: { newThreadExecution: async () => execution } },
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Coordinators" }));
    fireEvent.click(await screen.findByRole("button", { name: "Duplicate QA coordinator" }));
    fireEvent.change(screen.getByLabelText("Save in"), { target: { value: "global" } });
    expect((screen.getByRole("button", { name: "Save coordinator" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Copy Review staff" }));
    fireEvent.click(screen.getByRole("button", { name: "Save team" }));
    await screen.findByRole("checkbox", { name: "Review staff (copy) (Global)" });
    fireEvent.click(screen.getByRole("button", { name: "Save coordinator" }));
    await waitFor(() => expect(coordinatorSave).toHaveBeenCalledOnce());
    const team = teamSave.mock.calls[0][0].team;
    expect(team.id).not.toBe(original.id);
    expect(team.orchestrator.id).not.toBe(original.orchestrator.id);
    expect(team.workers[0].id).not.toBe(original.workers[0].id);
    const [input] = coordinatorSave.mock.calls[0];
    expect(input).toMatchObject({ projectId, scope: "global", orchestrator: {
      name: "QA coordinator (copy)", execution, teamIds: [team.id],
    } });
    expect(input.orchestrator.id).not.toBe(coordinator.id);
  } finally {
    slot.lifecycle.unmount();
  }
});

it("creates a coordinator from Agent settings and selects it for a new thread", async () => {
  const projectId = "proj_one";
  const execution = { providerId: "codex", model: "main-model", reasoningLevel: "" };
  const role = { id: crypto.randomUUID(), name: "Team lead", instructions: "", execution };
  const teams: AgentTeam[] = ["Development", "Review", "Support"].map((name) => ({
    id: crypto.randomUUID(), name, orchestrator: role,
    workers: [{ ...role, id: crypto.randomUUID(), name: "Worker" }],
  }));
  const profiles: MainOrchestrator[] = [];
  const rpc = {
    agent_teams_list: () => teams,
    agent_orchestrators_list: () => profiles,
    agent_orchestrators_save: (input: unknown) => {
      const { orchestrator } = input as { orchestrator: MainOrchestrator };
      profiles.push(orchestrator);
      return orchestrator;
    },
  };
  const settings = renderSlot({ component: ProjectAgents }, { projectId }, {
    experimental_rpcContract: agentTeamRpc,
    rpc,
    sdk: { projects: { newThreadExecution: async () => execution } },
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Coordinators" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start blank" }));
    await screen.findByTestId("bb-provider-model-picker");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Delivery" } });
    const color = screen.getByLabelText("Badge color") as HTMLInputElement;
    expect(color.value).toBe("#233c73");
    fireEvent.change(color, { target: { value: "#2255aa" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Coordinate delivery." } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Development (Project)" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Review (Project)" }));
    fireEvent.click(screen.getByRole("button", { name: "Save coordinator" }));
    await screen.findByRole("button", { name: /Delivery.*Development.*Review/ });
    expect(profiles).toEqual([expect.objectContaining({ name: "Delivery", instructions: "Coordinate delivery.", badgeColor: "#2255aa", teamIds: [teams[0].id, teams[1].id], execution })]);
  } finally {
    settings.lifecycle.unmount();
  }

  const spawn = vi.fn(() => ({ id: "thr_created" }));
  vi.stubGlobal("fetch", async () => Response.json({ sections: [], legacyNames: {}, assignments: {} }));
  const composer = renderSlot({ component: ProjectThreads }, { projectId }, {
    experimental_rpcContract: { ...agentTeamRpc, ...agentThreadLaunchRpc },
    rpc: { ...rpc, agent_thread_spawn: spawn },
  });
  try {
    const picker = within(screen.getByRole("group", { name: "Orchestrator" }));
    const coordinator = await picker.findByRole<HTMLInputElement>("radio", { name: "Delivery" });
    for (const { name } of teams) expect(picker.getByRole("radio", { name })).toBeTruthy();

    fireEvent.click(coordinator);
    expect(coordinator.checked).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(picker.getByRole("heading", { name: "Development" })).toBeTruthy();
    expect(picker.getByRole("heading", { name: "Review" })).toBeTruthy();
    expect(picker.queryByRole("heading", { name: "Support" })).toBeNull();
    expect(picker.getAllByText("main-model")).toHaveLength(5);
    const instructions = picker.getByText("Instructions for Delivery");
    fireEvent.click(instructions);
    expect(instructions.closest("details")?.open).toBe(true);
    expect(picker.getByText("Coordinate delivery.")).toBeTruthy();
    fireEvent.change(screen.getByTestId("bb-new-thread-composer-input"), { target: { value: "Ship export" } });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    await waitFor(() => expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request: expect.objectContaining({ projectId, providerId: "codex", model: "main-model" }),
      profile: { kind: "orchestrator", id: profiles[0].id },
    })));
  } finally {
    composer.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});

it("keeps an empty section and its new thread in the project where they were created", async () => {
  const ResponseType = globalThis.Response;
  const stored = new Map<string, ProjectSections>([
    ["proj_two", { sections: [{ id: "pws_second", name: "Only second project" }], legacyNames: {}, assignments: {} }],
  ]);
  const fetchSections = vi.fn(async (url: string, options?: RequestInit) => {
    const route = new URL(url, "https://bb.test");
    expect(route.pathname.endsWith(PROJECT_SECTIONS_ROUTE)).toBe(true);
    const projectId = route.searchParams.get("project")!;
    const state = stored.get(projectId) ?? { sections: [], legacyNames: {}, assignments: {} };
    if (options?.method === "POST") {
      const action = JSON.parse(String(options.body)) as SectionAction;
      if (action.action === "create") state.sections.push({ id: "pws_created", name: action.name });
      if (action.action === "assign") state.assignments[action.threadId] = action.id;
      stored.set(projectId, state);
    }
    return ResponseType.json(state);
  });
  vi.stubGlobal("fetch", fetchSections);
  const rows = [
    thread("thr_one", "proj_one", "Existing first project thread", "sec_work"),
    thread("thr_two", "proj_two", "Second project thread"),
  ];
  const spawn = vi.fn(async () => {
    rows.push(thread("thr_created", "proj_one", "New first project thread"));
    return { id: "thr_created" } as never;
  });
  const slot = renderSlot({ component: ProjectThreads }, { projectId: "proj_one" }, {
    sdk: { threads: { spawn } },
    sidebarThreads: { threads: rows, sections: [{ id: "sec_work", name: "Old section", createdAt: 0, updatedAt: 0 }] },
  });

  try {
    expect(await screen.findByRole("heading", { name: "Old section" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("button", { name: "Thread list options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "New section" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New section" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Section name" }), { target: { value: "Only first project" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("heading", { name: "Only first project" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "New thread in Only first project" }));
    fireEvent.change(screen.getByTestId("bb-new-thread-composer-input"), { target: { value: "Start work" } });
    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    await waitFor(() => expect(stored.get("proj_one")?.assignments.thr_created).toBe("pws_created"));
    slot.lifecycle.rerender(<ProjectThreads key="thr_created" projectId="proj_one" initialThread="thr_created" />);
    const createdSection = await screen.findByRole("heading", { name: "Only first project" });
    const created = screen.getByRole("button", { name: "New first project thread" });
    const section = createdSection.closest("div[draggable]")?.parentElement;
    expect(section?.contains(created)).toBe(true);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: "proj_one" }));

    slot.lifecycle.rerender(<ProjectThreads key="proj_two" projectId="proj_two" />);
    expect(await screen.findByRole("heading", { name: "Only second project" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Second project thread" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Only first project" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Old section" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New first project thread" })).toBeNull();

    slot.lifecycle.rerender(<ProjectThreads key="proj_one" projectId="proj_one" />);
    expect(await screen.findByRole("heading", { name: "Only first project" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New first project thread" })).toBeTruthy();
  } finally {
    slot.lifecycle.unmount();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  }
});
