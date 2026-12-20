import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { bbGitPlugin, gitHostContract, workspaceGitContract, projectWatchSignals, type GitDestination } from "./git-contract";

import { LOCAL_FS_CHANGED } from "../contract";

export function registerWorkspaceGit(bb: BbPluginApi) {
  async function resolveDestination(input: GitDestination, signal: AbortSignal) {
    const { projectId, sourceId, environmentId, repository } = input;
    if (environmentId !== undefined && sourceId === undefined) {
      const environment = await bb.sdk.environments.get({ environmentId, signal });
      if (environment.projectId !== projectId || environment.status !== "ready" || environment.path === null) {
        throw new Error("This environment is not a ready checkout in the selected project.");
      }
      if (repository !== undefined && repository !== environment.path) {
        const { repos } = await bb.sdk.environments.experimental_repos({ environmentId, signal });
        if (!repos.some(({ path }) => path === repository)) {
          throw new Error("This repository is no longer available in the selected environment.");
        }
      }
      return { cwd: repository ?? environment.path, hostId: environment.hostId, environmentId };
    }
    if (sourceId !== undefined && environmentId === undefined && repository === undefined) {
      const project = await bb.sdk.projects.get({ projectId, signal });
      const source = project.sources.find(({ id }) => id === sourceId);
      if (source !== undefined) return { cwd: source.path, hostId: source.hostId, environmentId: undefined };
    }
    throw new Error("Select a checkout from this project.");
  }

  type GitHost = ReturnType<typeof bb.hosts.experimental_client<typeof gitHostContract, typeof projectWatchSignals>>;
  let host: GitHost | undefined;
  const getHost = () => {
    if (!host) {
      host = bb.hosts.experimental_client({ contract: gitHostContract, experimental_signals: projectWatchSignals });
      host.experimental_onSignal("projectWatch", ({ hostId, payload }) => bb.realtime.publish(LOCAL_FS_CHANGED, { ...payload, hostId }));
    }
    return host;
  };
  const pendingWrites = new Set<string>();

  bb.rpc.register(workspaceGitContract, {
    project_search: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("project_search", { ...input, cwd }, { hostId, signal, timeoutMs: 25_000 });
    },
    project_index: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("project_index", { cwd, path: input.path, excludes: input.excludes, includes: input.includes }, { hostId, signal, timeoutMs: 100_000 });
    },
    project_watch_start: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("project_watch_start", { cwd, path: input.path, watchId: input.watchId }, { hostId, signal });
    },
    project_watch_stop: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("project_watch_stop", { cwd, watchId: input.watchId }, { hostId, signal });
    },
    project_directory: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("projectDirectory", { cwd, path: input.path }, { hostId, signal });
    },
    project_copy: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("projectCopy", { cwd, from: input.from, to: input.to }, { hostId, signal, timeoutMs: 100_000 });
    },
    git_snapshot: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("snapshot", { cwd }, { hostId, signal });
    },
    git_tree: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("tree", { cwd }, { hostId, signal });
    },
    git_file_revision: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("fileRevision", { cwd, path: input.path }, { hostId, signal });
    },
    git_detail: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("detail", { cwd, detail: input.detail }, { hostId, signal });
    },
    git_diff: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId } = await resolveDestination(input, signal);
      return getHost().call("diff", { cwd, diff: input.diff }, { hostId, signal });
    },
    git_action: async (input, { experimental_signal: signal }) => {
      const { cwd, hostId, environmentId } = await resolveDestination(input, signal);
      const key = JSON.stringify([hostId, cwd]);
      if (pendingWrites.has(key)) throw new Error("Another Git operation is running in this checkout.");
      pendingWrites.add(key);
      try {
        return await getHost().call("action", { cwd, action: input.action }, { hostId, signal, timeoutMs: 100_000 });
      } finally {
        pendingWrites.delete(key);
        if (environmentId !== undefined) {
          void bb.sdk.plugins.callRpc({
            pluginId: bbGitPlugin, method: "refresh", input: { environmentId },
            outputSchema: z.object({ ok: z.literal(true) }),
          }).catch(() => {});
        }
      }
    },
  });
}
