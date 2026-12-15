import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { AgentTeam, MainOrchestrator, agentTeamRpc } from "@/lib/agent-team-contract";
import { errorMessage } from "./utils";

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
