import { experimental_BbHttpError as BbHttpError, experimental_PluginRpcRefusal as PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { agentTeamRpc, ORCHESTRATOR_ID, ORCHESTRATOR_UNAVAILABLE } from "./agent-team-contract";
import { agentThreadLaunchRpc } from "./agent-thread-launch";
import { orchestratorUsageRpc } from "./orchestrator-usage-contract";

function isUnavailable(error: unknown) {
  return error instanceof BbHttpError && (error.code === "plugin_not_found" || error.code === "plugin_not_running");
}

export function registerOrchestratorClient(bb: BbPluginApi) {
  function forward<Input extends z.ZodType<Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"]>, Output>(
    method: string,
    contract: { input: Input; output: z.ZodType<Output> },
  ) {
    return async (input: z.output<Input>, { experimental_signal: signal }: { experimental_signal: AbortSignal }): Promise<Output> => {
      try {
        return await bb.sdk.plugins.callRpc({ pluginId: ORCHESTRATOR_ID, method, input, outputSchema: contract.output, signal });
      } catch (error) {
        if (isUnavailable(error)) throw new PluginRpcRefusal({ code: "not_found", message: ORCHESTRATOR_UNAVAILABLE });
        throw error;
      }
    };
  }

  bb.rpc.register(agentThreadLaunchRpc, {
    agent_thread_spawn: forward("agent_thread_spawn", agentThreadLaunchRpc.agent_thread_spawn),
  });

  const {
    agent_team_chat, agent_teams_list, agent_teams_save, agent_teams_delete,
    agent_orchestrators_list, agent_orchestrators_save, agent_orchestrators_delete,
    agent_thread_get, agent_thread_set,
  } = agentTeamRpc;
  // Reactive reads target Orchestrator directly so its invalidations reach both apps.
  bb.rpc.register({
    agent_team_chat, agent_teams_list, agent_teams_save, agent_teams_delete,
    agent_orchestrators_list, agent_orchestrators_save, agent_orchestrators_delete,
    agent_thread_get, agent_thread_set,
  }, {
    agent_team_chat: forward("agent_team_chat", agentTeamRpc.agent_team_chat),
    agent_teams_list: forward("agent_teams_list", agentTeamRpc.agent_teams_list),
    agent_teams_save: forward("agent_teams_save", agentTeamRpc.agent_teams_save),
    agent_teams_delete: forward("agent_teams_delete", agentTeamRpc.agent_teams_delete),
    agent_orchestrators_list: forward("agent_orchestrators_list", agentTeamRpc.agent_orchestrators_list),
    agent_orchestrators_save: forward("agent_orchestrators_save", agentTeamRpc.agent_orchestrators_save),
    agent_orchestrators_delete: forward("agent_orchestrators_delete", agentTeamRpc.agent_orchestrators_delete),
    agent_thread_get: forward("agent_thread_get", agentTeamRpc.agent_thread_get),
    agent_thread_set: forward("agent_thread_set", agentTeamRpc.agent_thread_set),
  });
}

export function orchestratorUsage(bb: BbPluginApi) {
  return {
    async catalog(projectId: string, signal: AbortSignal) {
      try {
        return await bb.sdk.plugins.callRpc({
          pluginId: ORCHESTRATOR_ID, method: "agent_usage_catalog", input: { projectId },
          outputSchema: orchestratorUsageRpc.agent_usage_catalog.output, signal,
        });
      } catch (error) {
        if (isUnavailable(error)) return null;
        throw error;
      }
    },
    threads(projectId: string, threadIds: string[], signal: AbortSignal) {
      return bb.sdk.plugins.callRpc({
        pluginId: ORCHESTRATOR_ID, method: "agent_usage_threads", input: { projectId, threadIds },
        outputSchema: orchestratorUsageRpc.agent_usage_threads.output, signal,
      });
    },
  };
}
