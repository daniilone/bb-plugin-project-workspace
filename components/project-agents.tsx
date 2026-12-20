import { useState, type FormEvent, useEffect } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker, useBbNavigate, useRpc, useSdk, type ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { defaultThreadBadgeColors, ORCHESTRATOR_ID, ORCHESTRATOR_UNAVAILABLE, type AgentScope, type AgentRole, type AgentTeam, type MainOrchestrator, type agentTeamRpc } from "@/lib/agent-team-contract";
import { errorMessage } from "./utils";
import { useAgentTeams, useMainOrchestrators } from "./thread-team";

type RoleDraft = Omit<AgentRole, "execution"> & { execution?: AgentRole["execution"] };
type TeamDraft = Omit<AgentTeam, "orchestrator" | "workers"> & { orchestrator: RoleDraft; workers: RoleDraft[] };
type OrchestratorDraft = RoleDraft & Pick<MainOrchestrator, "teamIds" | "scope">;

const fieldClass = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const newRole = (name = "", instructions = ""): RoleDraft => ({ id: crypto.randomUUID(), name, instructions });
const scopeOf = (profile: { scope?: "global" }): AgentScope => profile.scope ?? "project";
const copyName = (name: string) => name.slice(0, 73).trimEnd() + " (copy)";

function standardTeam(): TeamDraft {
  return {
    id: crypto.randomUUID(),
    name: "Software delivery",
    orchestrator: newRole("Team lead", [
      "Turn the user's request into a clear outcome and acceptance criteria. Delegate to the roles the task needs and give each assignment its scope, constraints, expected output, and verification criteria.",
      "Run independent assignments in parallel. Give workers separate files when they edit concurrently, and pass approved plans and implementation results to the roles that depend on them.",
      "Review the evidence from implementation and verification, resolve conflicting findings, and follow up on blockers. Report what shipped, what was verified, and what remains open.",
    ].join(" ")),
    workers: [
      newRole("Requirements analyst", "Review the request, existing behavior, and relevant project context. Describe the affected users and workflows, define observable acceptance criteria and edge cases, and flag ambiguities that would change the scope or outcome. Return findings and open decisions to the lead."),
      newRole("Technical planner", "Trace the relevant entry points, dependencies, and conventions. Propose a small, ordered implementation plan with affected files, reusable code, and checks. Call out compatibility, migration, or rollout concerns when they apply. Return the plan to the lead for assignment."),
      newRole("Implementer", "Make the assigned changes using existing project patterns and coordinate edits to shared files with the lead. Verify the normal entry points and relevant edge cases with focused checks. Report changed files, commands and results, and any behavior that remains unverified."),
      newRole("Test engineer", "Turn acceptance criteria into reproducible checks. Exercise the normal workflow and relevant boundary, failure, and regression cases. Run the existing tests first and add targeted regression coverage when needed and in scope. Report commands, results, and reproduction steps for failures."),
      newRole("Code reviewer", "Review the diff and affected callers for correctness, compatibility, maintainability, and relevant access or data handling risks. Prioritize actionable findings with file locations, triggering conditions, and expected behavior. State which areas you reviewed and surface gaps in the available evidence."),
      newRole("UX and accessibility reviewer", "Walk through the affected user flows and check navigation, labels, feedback, and recovery from errors. For visual interfaces, check keyboard access, focus, accessible names, and representative viewport sizes. Report issues with reproduction steps and their impact on users."),
      newRole("Technical writer", "Use the verified behavior to update the affected documentation, examples, or release notes when in scope. Check instructions and commands against the implementation. Summarize user-facing changes and any setup, compatibility, or migration steps that readers need."),
    ],
  };
}

function copyTeam(team: AgentTeam): TeamDraft {
  const copyRole = (role: AgentRole) => ({ ...role, id: crypto.randomUUID() });
  return { ...team, id: crypto.randomUUID(), name: copyName(team.name), orchestrator: copyRole(team.orchestrator), workers: team.workers.map(copyRole) };
}

function standardCoordinator(teamIds: string[]): OrchestratorDraft {
  return {
    ...newRole("Delivery orchestrator", "Match each request to the configured team's responsibilities. Give the team lead the goal, constraints and acceptance checks. Coordinate dependencies across teams, verify their reports, and summarize the outcome and unresolved blockers."),
    teamIds,
  };
}

function availableTeams(teams: AgentTeam[], scope: AgentScope) {
  return scope === "global" ? teams.filter((team) => team.scope === "global") : teams;
}

function defaultTeams(teams: AgentTeam[], scope: AgentScope) {
  const eligible = availableTeams(teams, scope);
  const preferred = eligible.find((team) => scopeOf(team) === scope && team.name === "Software delivery")
    ?? eligible.find((team) => scopeOf(team) === scope) ?? eligible[0];
  return preferred ? [preferred.id] : [];
}

function TargetScope({ projectId, scope, editable, disabled, onChange }: {
  projectId?: string;
  scope: AgentScope;
  editable: boolean;
  disabled: boolean;
  onChange: (scope: AgentScope) => void;
}) {
  if (!projectId || !editable) return <p className="text-sm text-muted-foreground">{scope === "global" ? "Global profile" : "Project profile"}</p>;
  return <label className="block space-y-1 text-sm">
    <span>Save in</span>
    <select value={scope} disabled={disabled} className={fieldClass} onChange={(event) => onChange(event.target.value === "global" ? "global" : "project")}>
      <option value="project">This project</option>
      <option value="global">Global library</option>
    </select>
  </label>;
}

export function ProjectAgents({ projectId }: { projectId?: string }) {
  const { teams, error, reload } = useAgentTeams(projectId);
  const navigate = useBbNavigate();
  const [tab, setTab] = useState<"teams" | "orchestrators">("teams");
  const [scope, setScope] = useState<AgentScope>(projectId ? "project" : "global");

  if (error?.includes(ORCHESTRATOR_UNAVAILABLE)) {
    return (
      <div className="space-y-2 p-4 text-sm">
        <p>{ORCHESTRATOR_UNAVAILABLE}</p>
        <Button asChild size="sm" variant="outline">
          <a href="https://github.com/daniilone/bb-plugin-orchestrator" target="_blank" rel="noreferrer">Install Orchestrator</a>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => navigate.experimental_toSettings({ section: "plugins" })}>Open plugin settings</Button>
        <Button size="sm" variant="ghost" onClick={reload}>Refresh</Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap justify-between gap-2 border-b border-border p-2">
        <nav aria-label="Agent settings" className="flex flex-wrap gap-1">
          <Button size="sm" variant={tab === "teams" ? "secondary" : "ghost"} aria-pressed={tab === "teams"} onClick={() => setTab("teams")}>Teams</Button>
          <Button size="sm" variant={tab === "orchestrators" ? "secondary" : "ghost"} aria-pressed={tab === "orchestrators"} onClick={() => setTab("orchestrators")}>Orchestrators</Button>
        </nav>
        <Button size="sm" variant="ghost" onClick={() => navigate.experimental_toPluginManagement(ORCHESTRATOR_ID)}>
          Manage Orchestrator plugin
        </Button>
        {projectId ? <nav aria-label="Profile scope" className="flex flex-wrap gap-1">
          <Button size="sm" variant={scope === "project" ? "secondary" : "ghost"} aria-pressed={scope === "project"} onClick={() => setScope("project")}>This project</Button>
          <Button size="sm" variant={scope === "global" ? "secondary" : "ghost"} aria-pressed={scope === "global"} onClick={() => setScope("global")}>Global library</Button>
        </nav> : null}
      </div>
      {error !== null ? <div role="alert" className="flex items-center gap-2 p-4 text-sm text-destructive">
        {error}
        <Button size="sm" variant="outline" onClick={reload}>Retry</Button>
      </div> : teams === null ? <p className="p-4 text-sm text-muted-foreground">Loading teams...</p>
        : tab === "teams" ? <AgentTeams key={scope} projectId={projectId} scope={scope} teams={teams} onChange={reload} onScope={setScope} />
        : <MainOrchestrators key={scope} projectId={projectId} scope={scope} teams={teams} onTeamsChange={reload} onScope={setScope} />}
    </div>
  );
}

function AgentTeams({ projectId, scope, teams, onChange, onScope }: {
  projectId?: string;
  scope: AgentScope;
  teams: AgentTeam[];
  onChange: () => void;
  onScope: (scope: AgentScope) => void;
}) {
  const [draft, setDraft] = useState<TeamDraft>();
  const visible = teams.filter((team) => scopeOf(team) === scope);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      {draft === undefined ? (
        <div className="max-w-2xl space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setDraft(standardTeam())}>New team</Button>
            <Button size="sm" variant="outline" onClick={() => setDraft({ id: crypto.randomUUID(), name: "", orchestrator: newRole("Team lead"), workers: [newRole()] })}>Start blank</Button>
          </div>
          {visible.length === 0 ? <p className="text-sm text-muted-foreground">No teams configured in this scope.</p> : null}
          {visible.map((team) => (
            <ProfileRow key={team.id} name={team.name}
              detail={[team.orchestrator, ...team.workers].map(({ name }) => name).join(" · ")}
              onEdit={() => setDraft(team)} onCopy={() => setDraft(copyTeam(team))} />
          ))}
        </div>
      ) : (
        <TeamEditor key={draft.id} projectId={projectId} initial={draft} initialScope={scope} existing={visible.some((team) => team.id === draft.id)}
          onCancel={() => setDraft(undefined)} onChange={(_, target) => { onChange(); setDraft(undefined); onScope(target); }} />
      )}
    </div>
  );
}

function ProfileRow({ name, detail, onEdit, onCopy }: { name: string; detail: string; onEdit: () => void; onCopy: () => void }) {
  return <div className="flex min-w-0 items-center gap-2 rounded-md border border-border p-2">
    <button type="button" onClick={onEdit} className="min-w-0 flex-1 rounded px-2 py-1 text-left hover:bg-accent">
      <span className="block break-words text-sm font-medium">{name}</span>
      <span className="block break-words text-xs text-muted-foreground">{detail}</span>
    </button>
    <Button size="sm" variant="ghost" aria-label={`Duplicate ${name}`} onClick={onCopy}>Duplicate</Button>
  </div>;
}

function useProfileExecution(projectId?: string) {
  const sdk = useSdk();
  const [result, setResult] = useState<{ projectId?: string; seed?: ExperimentalProviderModelPickerValue; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        let seed: ExperimentalProviderModelPickerValue;
        if (projectId !== undefined) {
          const { providerId, model } = await sdk.projects.newThreadExecution({ projectId, signal });
          seed = { providerId, model, reasoningLevel: "" };
        } else {
          const providers = await sdk.providers.list({ signal });
          const provider = providers.find(({ available, capabilities }) => available && capabilities.modelCatalogScope === "host");
          if (!provider) throw new Error("No provider is available on the primary machine.");
          const catalog = await sdk.providers.models({ signal, providerId: provider.id });
          const model = catalog.models.find((item) => item.isDefault) ?? catalog.models[0];
          if (!model) throw new Error(catalog.modelLoadError?.detail ?? "No default model is available on the primary machine.");
          seed = { providerId: model.routeProviderId ?? provider.id, model: model.model, reasoningLevel: model.defaultReasoningEffort };
        }
        if (!signal.aborted) setResult({ projectId, seed });
      } catch (cause) {
        if (!signal.aborted) setResult({ projectId, error: errorMessage(cause) });
      }
    }
    void load();
    return () => controller.abort();
  }, [sdk, projectId]);

  return result?.projectId === projectId ? { seed: result?.seed, catalogError: result?.error } : {};
}

function TeamEditor({ projectId, initial, initialScope, fixedScope, existing, onCancel, onChange }: {
  projectId?: string;
  initialScope: AgentScope;
  initial: TeamDraft;
  fixedScope?: boolean;
  existing: boolean;
  onCancel: () => void;
  onChange: (team: AgentTeam | null, scope: AgentScope) => void;
}) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const [draft, setDraft] = useState(initial);
  const [scope, setScope] = useState(initialScope);
  const executionProject = scope === "project" ? projectId : undefined;
  const { seed, catalogError } = useProfileExecution(executionProject);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const resolveRole = (role: RoleDraft): AgentRole | null => {
      const execution = role.execution ?? seed;
      return execution === undefined ? null : { ...role, execution };
    };
    const orchestrator = resolveRole(draft.orchestrator);
    const workers = draft.workers.map(resolveRole);
    if (orchestrator === null || !workers.every((role) => role !== null)) {
      setError("Choose a provider and model for every role.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onChange(await rpc.call("agent_teams_save", { ...(projectId ? { projectId } : {}), scope, team: { ...draft, orchestrator, workers } }), scope);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("agent_teams_delete", { ...(projectId ? { projectId } : {}), scope, teamId: draft.id });
      onChange(null, scope);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  return (
    <form className="max-w-2xl space-y-4" onSubmit={(event) => void submit(event)}>
      <TargetScope projectId={projectId} scope={scope} editable={!existing && !fixedScope} disabled={busy} onChange={setScope} />
      <label className="block space-y-1 text-sm">
        <span>Team name</span>
        <Input required maxLength={80} disabled={busy} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      {catalogError ? <p role="alert" className="text-sm text-destructive">{catalogError}</p> : null}
      <BadgeColorPicker value={draft.badgeColor} defaultColor={defaultThreadBadgeColors.team} disabled={busy}
        onChange={(badgeColor) => setDraft({ ...draft, badgeColor })} />
      <RoleEditor role={draft.orchestrator} legend="Team lead" projectId={executionProject} seed={seed} disabled={busy}
        onChange={(role) => setDraft({ ...draft, orchestrator: role })} />
      {draft.workers.map((role, index) => (
        <RoleEditor key={role.id} role={role} legend={`Worker ${index + 1}`} projectId={executionProject} seed={seed}
          defaultBadgeColor={defaultThreadBadgeColors.agent} disabled={busy}
          onChange={(updated) => setDraft({ ...draft, workers: draft.workers.map((worker) => worker.id === role.id ? updated : worker) })}
          onRemove={draft.workers.length > 1 ? () => setDraft({ ...draft, workers: draft.workers.filter((worker) => worker.id !== role.id) }) : undefined} />
      ))}
      <Button type="button" size="sm" variant="outline" disabled={busy || draft.workers.length >= 8}
        onClick={() => setDraft({ ...draft, workers: [...draft.workers, newRole()] })}>Add worker</Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>Save team</Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        {existing ? (
          <Button type="button" size="sm" variant={confirmDelete ? "destructive" : "ghost"} disabled={busy}
            onClick={() => { if (confirmDelete) void remove(); else setConfirmDelete(true); }}>
            {confirmDelete ? "Confirm delete team" : "Delete team"}
          </Button>
        ) : null}
      </div>
      {confirmDelete ? <p className="text-sm text-muted-foreground">Existing chats will keep their saved team settings.</p> : null}
    </form>
  );
}

function MainOrchestrators({ projectId, scope, teams, onTeamsChange, onScope }: {
  projectId?: string;
  scope: AgentScope;
  teams: AgentTeam[];
  onTeamsChange: () => void;
  onScope: (scope: AgentScope) => void;
}) {
  const { orchestrators, error, reload } = useMainOrchestrators(projectId);
  const [draft, setDraft] = useState<OrchestratorDraft>();
  const [template, setTemplate] = useState(false);
  const visible = orchestrators?.filter((orchestrator) => scopeOf(orchestrator) === scope);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      {error ? <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
        {error}<Button size="sm" variant="outline" onClick={reload}>Retry</Button>
      </div> : visible === undefined ? <p className="text-sm text-muted-foreground">Loading orchestrators...</p>
        : draft ? <MainOrchestratorEditor key={draft.id} projectId={projectId} initial={draft} initialScope={scope} template={template} teams={teams}
          existing={visible.some(({ id }) => id === draft.id)} onCancel={() => setDraft(undefined)} onTeamsChange={onTeamsChange}
          onChange={(target) => { reload(); setDraft(undefined); onScope(target); }} />
        : <div className="max-w-2xl space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => { setTemplate(true); setDraft(standardCoordinator(defaultTeams(teams, scope))); }}>New orchestrator</Button>
            <Button size="sm" variant="outline" onClick={() => { setTemplate(false); setDraft({ ...newRole(), teamIds: [] }); }}>Start blank</Button>
          </div>
          {visible.length === 0 ? <p className="text-sm text-muted-foreground">No orchestrators configured in this scope.</p> : null}
          {visible.map((orchestrator) => {
            const names = availableTeams(teams, scope).filter(({ id }) => orchestrator.teamIds.includes(id)).map(({ name }) => name);
            return <ProfileRow key={orchestrator.id} name={orchestrator.name} detail={names.length ? names.join(" · ") : "No available teams"}
              onEdit={() => { setTemplate(false); setDraft(orchestrator); }}
              onCopy={() => { setTemplate(false); setDraft({ ...orchestrator, id: crypto.randomUUID(), name: copyName(orchestrator.name) }); }} />;
          })}
        </div>}
    </div>
  );
}

function MainOrchestratorEditor({ projectId, initial, initialScope, template, teams, existing, onCancel, onChange, onTeamsChange }: {
  projectId?: string;
  initial: OrchestratorDraft;
  initialScope: AgentScope;
  template: boolean;
  teams: AgentTeam[];
  existing: boolean;
  onCancel: () => void;
  onChange: (scope: AgentScope) => void;
  onTeamsChange: () => void;
}) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const [scope, setScope] = useState(initialScope);
  const executionProject = scope === "project" ? projectId : undefined;
  const { seed, catalogError } = useProfileExecution(executionProject);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [teamDraft, setTeamDraft] = useState<{ team: TeamDraft; replaces?: string }>();
  const [addedTeams, setAddedTeams] = useState<AgentTeam[]>([]);
  const allTeams = [...new Map([...addedTeams, ...teams].map((team) => [team.id, team])).values()];
  const eligible = availableTeams(allTeams, scope);
  const teamIds = draft.teamIds.filter((id) => eligible.some((team) => team.id === id));
  const projectLinks = scope === "global"
    ? allTeams.filter((team) => team.scope !== "global" && draft.teamIds.includes(team.id))
    : [];

  function changeScope(target: AgentScope) {
    setScope(target);
    if (template) setDraft((current) => ({ ...current, teamIds: defaultTeams(allTeams, target) }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const execution = draft.execution ?? seed;
    if (busy) return;
    if (execution === undefined || teamIds.length === 0) {
      setError("Choose a provider, a model, and at least one team.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await rpc.call("agent_orchestrators_save", { ...(projectId ? { projectId } : {}), scope, orchestrator: { ...draft, execution, teamIds } });
      onChange(scope);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("agent_orchestrators_delete", { ...(projectId ? { projectId } : {}), scope, orchestratorId: draft.id });
      onChange(scope);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  if (teamDraft) {
    return <TeamEditor key={teamDraft.team.id} projectId={projectId} initial={teamDraft.team} initialScope={scope} fixedScope existing={false}
      onCancel={() => setTeamDraft(undefined)} onChange={(team) => {
        if (team === null) return;
        setAddedTeams((current) => [...current, team]);
        setDraft((current) => ({ ...current, teamIds: [...current.teamIds.filter((id) => id !== teamDraft.replaces), team.id] }));
        setTeamDraft(undefined);
        onTeamsChange();
      }} />;
  }

  return (
    <form className="max-w-2xl space-y-4" onSubmit={(event) => void submit(event)}>
      {catalogError ? <p role="alert" className="text-sm text-destructive">{catalogError}</p> : null}
      <TargetScope projectId={projectId} scope={scope} editable={!existing} disabled={busy} onChange={changeScope} />
      <RoleEditor role={draft} legend="Orchestrator" nameLabel="Name" projectId={executionProject} seed={seed}
        defaultBadgeColor={defaultThreadBadgeColors.orchestrator} disabled={busy}
        onChange={(role) => setDraft((current) => ({ ...role, teamIds: current.teamIds }))} />
      <fieldset className="min-w-0 space-y-2 rounded-md border border-border p-3 text-sm" disabled={busy}>
        <legend className="px-1 font-medium">Available teams</legend>
        {eligible.length === 0 ? <p className="text-muted-foreground">Create a standard team to give this orchestrator its first assignment option.</p> : null}
        {eligible.map(({ id, name, scope: teamScope }) => <label key={id} className="flex items-center gap-2">
          <input type="checkbox" checked={draft.teamIds.includes(id)} onChange={(event) => {
            const checked = event.currentTarget.checked;
            setDraft((current) => ({ ...current, teamIds: checked ? [...current.teamIds, id] : current.teamIds.filter((teamId) => teamId !== id) }));
          }} />
          <span className="min-w-0 break-words">{name} <span className="text-muted-foreground">({teamScope === "global" ? "Global" : "Project"})</span></span>
        </label>)}
        {projectLinks.length > 0 ? <div className="space-y-2 border-t border-border pt-2">
          <p className="text-muted-foreground">Copy linked project teams to the global library or select existing global teams.</p>
          {projectLinks.map((team) => <Button key={team.id} type="button" size="sm" variant="outline"
            onClick={() => setTeamDraft({ team: copyTeam(team), replaces: team.id })}>Copy {team.name}</Button>)}
        </div> : null}
        <Button type="button" size="sm" variant="outline" onClick={() => setTeamDraft({ team: standardTeam() })}>Add standard team</Button>
      </fieldset>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || teamIds.length === 0}>Save orchestrator</Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        {existing ? <Button type="button" size="sm" variant={confirmDelete ? "destructive" : "ghost"} disabled={busy}
          onClick={() => { if (confirmDelete) void remove(); else setConfirmDelete(true); }}>
          {confirmDelete ? "Confirm delete orchestrator" : "Delete orchestrator"}
        </Button> : null}
      </div>
      {confirmDelete ? <p className="text-sm text-muted-foreground">Current team assignments can still report results. This profile will stop accepting new assignments.</p> : null}
    </form>
  );
}

function BadgeColorPicker({ value, defaultColor, disabled, onChange }: {
  value?: string;
  defaultColor: string;
  disabled: boolean;
  onChange: (color: string | undefined) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label className="flex items-center gap-2">
        <span>Badge color</span>
        <input type="color" value={value ?? defaultColor} disabled={disabled}
          className="h-8 w-10 cursor-pointer rounded border border-input bg-background p-1"
          onChange={(event) => onChange(event.currentTarget.value)} />
      </label>
      {value !== undefined ? <Button type="button" variant="ghost" size="sm" disabled={disabled}
        onClick={() => onChange(undefined)}>Use default color</Button> : null}
    </div>
  );
}

function RoleEditor({ role, legend, nameLabel = "Role name", projectId, seed, defaultBadgeColor, disabled, onChange, onRemove }: {
  role: RoleDraft;
  legend: string;
  nameLabel?: string;
  projectId?: string;
  seed?: ExperimentalProviderModelPickerValue;
  defaultBadgeColor?: string;
  disabled: boolean;
  onChange: (role: RoleDraft) => void;
  onRemove?: () => void;
}) {
  const selection = role.execution ?? seed;
  return (
    <fieldset className="min-w-0 space-y-2 rounded-md border border-border p-3" disabled={disabled}>
      <legend className="px-1 text-sm font-medium">{legend}</legend>
      <label className="block space-y-1 text-sm">
        <span>{nameLabel}</span>
        <Input required maxLength={80} value={role.name} onChange={(event) => onChange({ ...role, name: event.target.value })} />
      </label>
      {defaultBadgeColor ? <BadgeColorPicker value={role.badgeColor} defaultColor={defaultBadgeColor} disabled={disabled}
        onChange={(badgeColor) => onChange({ ...role, badgeColor })} /> : null}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Provider and model</span>
        {selection === undefined ? <span className="text-muted-foreground">Select when the catalog is available</span> : (
          <ProviderModelPicker value={selection} routing={projectId ? { kind: "project", projectId } : undefined}
            disabled={disabled} onChange={(execution) => onChange({ ...role, execution })} />
        )}
      </div>
      <label className="block space-y-1 text-sm">
        <span>Instructions</span>
        <textarea className={fieldClass} rows={3} maxLength={4000} value={role.instructions} onChange={(event) => onChange({ ...role, instructions: event.target.value })} />
      </label>
      {onRemove ? <Button type="button" size="sm" variant="ghost" onClick={onRemove}>Remove worker</Button> : null}
    </fieldset>
  );
}
