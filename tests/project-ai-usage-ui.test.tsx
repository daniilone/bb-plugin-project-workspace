// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect, it, vi } from "vitest";
import { ProjectAiUsagePage } from "../components/project-ai-usage";
import { emptyAiUsage, projectAiUsageRpc, type ProjectAiUsage } from "../lib/project-ai-usage-contract";

it("filters the chart and breakdowns by thread group and requests the selected dates", async () => {
  const report: ProjectAiUsage = {
    groups: [{ id: "review", name: "Review" }],
    teams: [{ id: "team", name: "Team", members: [{ id: "agent", name: "Agent" }] }],
    coordinators: [{ id: "coordinator", name: "Release coordinator" }],
    threadsWithoutUsage: 0,
    rows: [
      { ...emptyAiUsage(), date: "2026-12-10", provider: "codex", model: "gpt-6.2-sol", group: "review", team: "team", member: "agent", coordinator: "coordinator",
        tokens: 100, input: 90, output: 10, estimatedUsd: 0.02, pricedTokens: 100 },
      { ...emptyAiUsage(), date: "2026-12-11", provider: "pi", model: "custom", group: null, team: null, member: null, coordinator: null,
        tokens: 30, input: 20, output: 10 },
    ],
  };
  const load = vi.fn(({ from, through }) => ({
    ...report,
    rows: report.rows.filter(({ date }) => (from === null || date >= from) && (through === null || date <= through)),
  }));
  const slot = renderSlot({ component: ProjectAiUsagePage }, { projectId: "proj_usage" }, {
    experimental_rpcContract: projectAiUsageRpc,
    rpc: { project_ai_usage: load },
  });
  try {
    await screen.findByRole("table", { name: "Thread groups" });
    fireEvent.click(screen.getByRole("button", { name: "All time" }));
    const groups = await screen.findByRole("table", { name: "Thread groups" });
    const coordinators = screen.getByRole("table", { name: "Orchestrators" });
    const filters = screen.getAllByRole("combobox");
    expect(filters.indexOf(screen.getByRole("combobox", { name: "Orchestrator" })))
      .toBeLessThan(filters.indexOf(screen.getByRole("combobox", { name: "Team" })));
    expect(screen.getAllByRole("table").map((table) => table.getAttribute("aria-label")))
      .toEqual(["Providers and models", "Orchestrators", "Teams and members", "Thread groups"]);
    fireEvent.click(within(coordinators).getByRole("button", { name: "Release coordinator" }));
    const coordinator = screen.getByRole("combobox", { name: "Orchestrator" });
    expect(coordinator).toHaveProperty("value", "coordinator");
    expect(screen.getByText("Total tokens").nextElementSibling?.textContent).toBe("100");
    expect(screen.getByRole("button", { name: "Dec 10 · 100 tokens" })).toBeTruthy();
    fireEvent.change(coordinator, { target: { value: "-" } });
    expect(screen.getByText("Total tokens").nextElementSibling?.textContent).toBe("30");
    fireEvent.change(coordinator, { target: { value: "" } });
    expect(screen.getByText("Total tokens").nextElementSibling?.textContent).toBe("130");
    fireEvent.click(within(groups).getByRole("button", { name: "Review" }));

    expect(screen.getByRole("combobox", { name: "Thread group" })).toHaveProperty("value", "review");
    const providers = screen.getByRole("table", { name: "Providers and models" });
    expect(within(providers).queryByRole("button", { name: "Pi" })).toBeNull();
    fireEvent.click(within(providers).getByRole("button", { name: "Codex" }));
    expect(within(providers).getByRole("rowheader", { name: "gpt-6.2-sol" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Estimated API cost" }));
    expect(screen.getByRole("button", { name: "Estimated API cost" })).toHaveProperty("ariaPressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Custom range" }));
    fireEvent.change(screen.getByLabelText("From", { exact: true }), { target: { value: "2026-12-11" } });
    fireEvent.change(screen.getByLabelText("Through", { exact: true }), { target: { value: "2026-12-11" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("No token usage for the selected dates and filters.");
    expect(load).toHaveBeenLastCalledWith({ projectId: "proj_usage", from: "2026-12-11", through: "2026-12-11" });
  } finally {
    slot.lifecycle.unmount();
  }
});
