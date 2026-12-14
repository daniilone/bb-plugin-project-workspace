import { useEffect, useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";
import { Icon } from "./ui/icon";
import type { AgentRole, AgentTeam, MainOrchestrator, ThreadAgentSummary, agentTeamRpc } from "@/lib/agent-team-contract";
import { errorMessage } from "./utils";

const orchestratorPrefix = "orchestrator:";

function hasAvailableTeam(profile: MainOrchestrator, teams: readonly AgentTeam[]) {
  return teams.some(({ id, scope }) => profile.teamIds.includes(id) && (profile.scope !== "global" || scope === "global"));
}

function profileLabel({ name, scope }: { name: string; scope?: "global" }) {
  return scope === "global" ? `${name} (Global)` : name;
}

export function selectedOrchestratorId(value: string) {
  return value.startsWith(orchestratorPrefix) ? value.slice(orchestratorPrefix.length) : null;
}

export function useAgentTeams(projectId?: string) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const [teams, setTeams] = useState<AgentTeam[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    void rpc.call("agent_teams_list", projectId ? { projectId } : {}).then((result) => {
      if (current) setTeams(result);
    }).catch((cause) => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [rpc, projectId, revision]);

  return { teams, error, reload: () => setRevision((value) => value + 1) };
}

export function useMainOrchestrators(projectId?: string) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const [orchestrators, setOrchestrators] = useState<MainOrchestrator[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    void rpc.call("agent_orchestrators_list", projectId ? { projectId } : {}).then((result) => {
      if (current) setOrchestrators(result);
    }).catch((cause) => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [rpc, projectId, revision]);
  return { orchestrators, error, reload: () => setRevision((value) => value + 1) };
}

export function NewThreadProfilePicker({ teams, orchestrators, value, onChange }: {
  teams: readonly AgentTeam[];
  orchestrators: readonly MainOrchestrator[];
  value: string;
  onChange: (id: string) => void;
}) {
  const name = useId();
  const orchestratorId = selectedOrchestratorId(value);
  const team = teams.find(({ id }) => id === value);
  const orchestrator = orchestrators.find(({ id }) => id === orchestratorId);
  const groups = [
    { label: "Coordinators", options: orchestrators.map((profile) => ({ id: orchestratorPrefix + profile.id, name: profileLabel(profile), disabled: !hasAvailableTeam(profile, teams) })) },
    { label: "Teams", options: teams.map((profile) => ({ id: profile.id, name: profileLabel(profile), disabled: false })) },
  ];

  function option(id: string, label: string, disabled = false) {
    return (
      <label key={id} className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm hover:bg-muted has-[:checked]:border-primary has-[:checked]:bg-muted">
        <input type="radio" name={name} value={id} checked={value === id} disabled={disabled} onChange={() => onChange(id)}
          className="mt-1 shrink-0 accent-primary focus-visible:outline-ring" />
        <span className="min-w-0 break-words">{label}{disabled ? " (No available teams)" : ""}</span>
      </label>
    );
  }

  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-border px-3 pb-3 pt-1">
      <legend className="px-1 text-sm font-medium">Orchestrator</legend>
      <div className="flex flex-wrap gap-2">{option("", "No profile")}</div>
      {groups.filter(({ options }) => options.length > 0).map(({ label, options }) => (
        <div key={label} className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
          <div className="flex flex-wrap gap-2">{options.map(({ id, name, disabled }) => option(id, name, disabled))}</div>
        </div>
      ))}
      {team || orchestrator ? (
        <div className="min-w-0 space-y-3">
          {team ? <TeamComposition team={team} /> : null}
          {orchestrator ? <OrchestratorComposition orchestrator={orchestrator} teams={teams} /> : null}
        </div>
      ) : value ? <p className="text-sm text-muted-foreground">This profile is unavailable.</p> : null}
    </fieldset>
  );
}

export function ThreadTeamSelect({ teams, orchestrators, value, onChange, disabled, current }: {
  teams: readonly AgentTeam[];
  orchestrators: readonly MainOrchestrator[];
  value: string;
  onChange: (id: string) => void | Promise<void>;
  disabled?: boolean;
  current?: ThreadAgentSummary;
}) {
  const tabs = ["orchestrators", "teams"] as const;
  type Tab = (typeof tabs)[number];
  const labels = { orchestrators: "Coordinators", teams: "Teams" };
  const id = useId();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("orchestrators");
  const [drafts, setDrafts] = useState<Record<Tab, string>>({ orchestrators: "", teams: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const currentOrchestratorId = selectedOrchestratorId(value);
  const applied = currentOrchestratorId === null
    ? teams.find((team) => team.id === value)
    : orchestrators.find((orchestrator) => orchestrator.id === currentOrchestratorId);
  const appliedName = applied ? profileLabel(applied) : current ? current.name + " (unavailable)" : "No profile";
  const draft = drafts[tab];
  const team = tab === "teams" ? teams.find(({ id }) => id === draft) : undefined;
  const orchestrator = tab === "orchestrators"
    ? orchestrators.find(({ id }) => id === selectedOrchestratorId(draft))
    : undefined;
  const options = tab === "teams"
    ? teams.map((profile) => ({ value: profile.id, name: profileLabel(profile) }))
    : orchestrators.map((profile) => ({ value: orchestratorPrefix + profile.id, name: profileLabel(profile) }));

  function changeOpen(nextOpen: boolean) {
    if (saving) return;
    if (nextOpen) {
      setTab(currentOrchestratorId !== null || (!value && orchestrators.length > 0) ? "orchestrators" : "teams");
      setDrafts({
        teams: currentOrchestratorId === null ? value : "",
        orchestrators: currentOrchestratorId === null ? "" : value,
      });
      setError(null);
    }
    setOpen(nextOpen);
  }

  function preview(next: string) {
    setDrafts((previous) => ({ ...previous, [tab]: next }));
    setError(null);
  }

  async function apply() {
    setSaving(true);
    setError(null);
    try {
      await onChange(draft);
      setOpen(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="min-w-0 max-w-full" disabled={disabled}>
          <Icon name="orchestrator/network" fallback="Share" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="shrink-0 text-muted-foreground">Orchestrator</span>
          <span className="truncate">{appliedName}</span>
          <Icon name="ChevronDown" className="size-4 shrink-0" />
        </Button>
      </DialogTrigger>
      <DialogContent hideCloseButton className="flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-3xl flex-col gap-3 p-4 sm:p-6">
        <DialogHeader className="shrink-0">
          <DialogTitle>Choose an Orchestrator profile</DialogTitle>
          <DialogDescription>Review the roles, models and instructions before applying your selection.</DialogDescription>
        </DialogHeader>
        <div role="tablist" aria-label="Orchestrator profiles" className="flex shrink-0 flex-wrap gap-1 border-b border-border">
          {tabs.map((item) => (
            <button type="button" key={item} role="tab" id={id + item} aria-controls={tab === item ? id + "-panel-" + item : undefined}
              aria-selected={tab === item} tabIndex={tab === item ? 0 : -1} disabled={saving}
              className="rounded-t-md border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground hover:bg-muted focus-visible:outline-ring aria-selected:border-primary aria-selected:font-medium aria-selected:text-foreground"
              onClick={() => { setTab(item); setError(null); }}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[1] : item === tabs[0] ? tabs[1] : tabs[0];
                setTab(next);
                setError(null);
                event.currentTarget.ownerDocument.getElementById(id + next)?.focus();
              }}>
              {labels[item]}
            </button>
          ))}
        </div>
        <div role="tabpanel" key={tab} id={id + "-panel-" + tab} aria-labelledby={id + tab}
          className="grid min-h-0 gap-4 overflow-y-auto sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:grid-rows-[minmax(0,1fr)] sm:overflow-hidden">
          <div className="max-h-40 min-w-0 space-y-1 overflow-y-auto p-1 sm:max-h-none">
            {[{ value: "", name: "No profile" }, ...options].map((option) => (
              <Button key={option.value} type="button" variant={draft === option.value ? "secondary" : "ghost"}
                aria-pressed={draft === option.value} disabled={saving}
                className="h-auto min-h-8 w-full justify-start whitespace-normal text-left"
                onClick={() => preview(option.value)}>
                <span className="min-w-0 break-words">{option.name}</span>
              </Button>
            ))}
            {options.length === 0 ? <p className="px-3 py-1 text-sm text-muted-foreground">No {labels[tab].toLowerCase()} available.</p> : null}
          </div>
          <div className="min-w-0 space-y-3 rounded-lg border border-border p-3 sm:overflow-y-auto">
            {team ? <TeamComposition team={team} /> : null}
            {orchestrator ? <OrchestratorComposition orchestrator={orchestrator} teams={teams} /> : null}
            {!team && !orchestrator ? <p className="text-sm text-muted-foreground">
              {draft ? "This profile is unavailable." : "Select a profile to inspect its composition."}
            </p> : null}
          </div>
        </div>
        {error ? <p role="alert" className="shrink-0 text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="shrink-0">
          <DialogClose asChild><Button type="button" variant="outline" disabled={saving}>Cancel</Button></DialogClose>
          <Button type="button" disabled={saving || draft === value || Boolean(draft && !team && !orchestrator) || (orchestrator !== undefined && !hasAvailableTeam(orchestrator, teams))}
            onClick={() => void apply()}>{saving ? "Applying…" : "Apply selection"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OrchestratorComposition({ orchestrator, teams }: { orchestrator: MainOrchestrator; teams: readonly AgentTeam[] }) {
  return (
    <>
      <RoleDetails role={orchestrator} label="Team coordinator" />
      <h3 className="text-sm font-semibold">Teams</h3>
      {orchestrator.teamIds.map((teamId) => {
        const linkedTeam = teams.find(({ id, scope }) => id === teamId && (orchestrator.scope !== "global" || scope === "global"));
        return linkedTeam
          ? <TeamComposition key={teamId} team={linkedTeam} />
          : <p key={teamId} className="text-sm text-muted-foreground">Team unavailable.</p>;
      })}
    </>
  );
}

function TeamComposition({ team }: { team: AgentTeam }) {
  return (
    <section className="space-y-2 rounded-md border border-border p-3">
      <h4 className="break-words text-sm font-semibold">{team.name}</h4>
      <RoleDetails role={team.orchestrator} label="Team lead" />
      {team.workers.map((role) => <RoleDetails key={role.id} role={role} label="Worker" />)}
    </section>
  );
}

function RoleDetails({ role, label }: { role: AgentRole; label: string }) {
  return (
    <div className="space-y-1 rounded-md bg-muted/50 p-2 text-sm">
      <div className="break-words"><span className="font-medium">{role.name}</span> <span className="text-xs text-muted-foreground">· {label}</span></div>
      <p className="break-words text-xs text-muted-foreground">Model <span className="font-medium text-foreground">{role.execution.model}</span> · {role.execution.providerId}</p>
      {role.instructions ? (
        <details>
          <summary className="w-fit cursor-pointer rounded-sm text-xs font-medium focus-visible:outline-ring">Instructions for {role.name}</summary>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm">{role.instructions}</p>
        </details>
      ) : <p className="text-xs text-muted-foreground">No instructions</p>}
    </div>
  );
}

export function ThreadTeamControls({ projectId, threadId, teams, orchestrators }: {
  projectId: string;
  threadId: string;
  teams: readonly AgentTeam[];
  orchestrators: readonly MainOrchestrator[];
}) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const [team, setTeam] = useState<ThreadAgentSummary>();
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    void rpc.call("agent_thread_get", { projectId, threadId }).then((result) => {
      if (current) setTeam(result);
    }).catch((cause) => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [rpc, projectId, threadId, retry]);

  async function change(value: string) {
    const orchestratorId = selectedOrchestratorId(value);
    setTeam(await rpc.call("agent_thread_set", {
      projectId, threadId, ...(orchestratorId === null ? { teamId: value || null } : { orchestratorId }),
    }));
  }

  return (
    <div className="shrink-0 space-y-1 border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <ThreadTeamSelect teams={teams} orchestrators={orchestrators}
          value={team?.kind === "orchestrator" ? orchestratorPrefix + team.id : team?.id ?? ""} current={team} disabled={team === undefined}
          onChange={change} />
      </div>
      {team ? <p className="text-xs text-muted-foreground">This thread keeps its provider and model. {team.kind === "orchestrator"
        ? "The coordinator assigns work to its configured teams."
        : "The team supplies its roles and instructions."}</p> : null}
      {error ? <div className="flex items-center gap-2 text-xs text-destructive" role="alert">
        {error}
        {team === undefined ? <Button variant="ghost" size="sm" onClick={() => setRetry((value) => value + 1)}>Retry</Button> : null}
      </div> : null}
    </div>
  );
}
