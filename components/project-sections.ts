import { useEffect, useRef, useState } from "react";
import { experimental_usePluginId, useRealtime } from "@get-bb/plugin-sdk/app";
import {
  PROJECT_SECTIONS_CHANGED,
  PROJECT_SECTIONS_ROUTE,
  projectSectionsSchema,
  type ProjectSections,
  type SectionAction,
} from "../lib/project-sections";
import { errorMessage } from "./utils";

export function useProjectSections(projectId: string) {
  const pluginId = experimental_usePluginId();
  const url = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${PROJECT_SECTIONS_ROUTE}?${new URLSearchParams({ project: projectId })}`;
  const [state, setState] = useState<ProjectSections | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const writes = useRef(0);

  const refresh = () => setRevision((value) => value + 1);
  useRealtime(PROJECT_SECTIONS_CHANGED, (payload) => {
    if ((payload as { projectId?: string } | null)?.projectId === projectId) refresh();
  });

  useEffect(() => {
    const controller = new AbortController();
    const write = writes.current;
    void fetch(url, { signal: controller.signal }).then(readResponse).then((next) => {
      if (controller.signal.aborted || write !== writes.current) return;
      setState(next);
      setLoadError(null);
    }).catch((cause) => {
      if (!controller.signal.aborted && write === writes.current) setLoadError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [url, revision]);

  const change = async (action: SectionAction) => {
    const write = ++writes.current;
    try {
      const next = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      }).then(readResponse);
      if (write === writes.current) {
        setState(next);
        setLoadError(null);
      }
    } finally {
      refresh();
    }
  };

  return { state, loadError, refresh, change };
}

async function readResponse(response: Response): Promise<ProjectSections> {
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? `Could not load or update sections (${response.status})`);
  return projectSectionsSchema.parse(data);
}
