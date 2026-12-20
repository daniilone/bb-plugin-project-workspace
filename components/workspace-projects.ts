import { useEffect, useState, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { backingProjectIds, type WorkspaceHierarchy } from "../lib/workspace-hierarchy";
import { errorMessage } from "./utils";

export type WorkspaceProject = { id: string; name: string; kind: "standard" | "personal"; sourcePath?: string };

export function visibleWorkspaceProjects(projects: WorkspaceProject[] | null, hierarchy: WorkspaceHierarchy) {
  const hiddenIds = backingProjectIds(hierarchy);
  return (projects ?? []).filter(({ id, name }) =>
    !hiddenIds.has(id) && !name.startsWith("[Space] ") && !name.startsWith("[Env] "),
  );
}

let revision = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return revision;
}

export function refreshWorkspaceProjects() {
  revision += 1;
  for (const listener of listeners) listener();
}

export function useWorkspaceProjects(isPicker: boolean) {
  const { projects: sdkProjects } = useSdk();
  const currentRevision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [projects, setProjects] = useState<WorkspaceProject[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedRevision, setLoadedRevision] = useState(-1);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void sdkProjects.list({ includePersonal: true, signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) {
        setProjects(items.map(({ id, name, kind, sources = [] }) => ({
          id,
          name,
          kind,
          sourcePath: (sources.find((source) => source.isDefault) ?? sources[0])?.path,
        })));
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoadedRevision(currentRevision);
    });
    return () => controller.abort();
  }, [sdkProjects, isPicker, currentRevision]);

  return { projects, error, refreshing: currentRevision !== loadedRevision };
}
