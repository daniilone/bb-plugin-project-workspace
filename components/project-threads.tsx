import { useEffect, useState } from "react";
import { ThreadChat, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { errorMessage } from "./utils";
import { readWorkspaceThread, rememberWorkspaceThread } from "./workspace-state";

const pageSize = 40;

export function ProjectThreads({ projectId, initialThread }: { projectId: string; initialThread?: string }) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [threads, setThreads] = useState<{ id: string; title: string | null; titleFallback: string | null }[]>([]);
  const [selected, setSelected] = useState(() => initialThread ?? readWorkspaceThread(projectId));
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (selected !== undefined) rememberWorkspaceThread(projectId, selected);
  }, [projectId, selected]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void sdk.threads.list({ projectId, archived: false, limit: pageSize, offset, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setThreads((previous) => {
        if (offset === 0) return result;
        const shown = new Set(previous.map((thread) => thread.id));
        return [...previous, ...result.filter((thread) => !shown.has(thread.id))];
      });
      setHasMore(result.length === pageSize);
      setLoading(false);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setError(errorMessage(cause));
      setLoading(false);
    });
    return () => controller.abort();
  }, [sdk, projectId, offset, refresh]);

  return (
    <section aria-label="Project threads" className="flex min-h-0 flex-1 flex-col @lg:flex-row">
      <div className="flex min-h-0 shrink-0 flex-col border-b border-border @lg:w-56 @lg:border-b-0 @lg:border-r">
        <div className="flex items-center gap-2 border-b border-border p-2">
          <Button size="sm" onClick={() => navigate.toCompose({ projectId })}>New thread</Button>
          <Button size="sm" variant="ghost" onClick={() => { setOffset(0); setRefresh((value) => value + 1); }}>Refresh</Button>
        </div>
        <div className="max-h-48 overflow-auto p-2 @lg:max-h-none">
          {loading && threads.length === 0 ? <p className="p-2 text-xs text-muted-foreground">Loading threads…</p> : null}
          {error === null ? null : <p className="p-2 text-xs text-destructive" role="alert">{error}</p>}
          {!loading && error === null && threads.length === 0 ? <p className="p-2 text-xs text-muted-foreground">No project threads yet.</p> : null}
          {threads.map((thread) => (
            <button
              key={thread.id}
              type="button"
              aria-current={selected === thread.id ? "true" : undefined}
              className={cn("block w-full truncate rounded px-2 py-1.5 text-left text-sm hover:bg-accent", selected === thread.id && "bg-accent")}
              onClick={() => setSelected(thread.id)}
            >
              {thread.title ?? thread.titleFallback ?? "Untitled thread"}
            </button>
          ))}
          {hasMore ? <Button variant="ghost" size="sm" disabled={loading} onClick={() => setOffset((count) => count + pageSize)}>More threads</Button> : null}
        </div>
      </div>
      <div className="min-h-0 min-w-0 flex-1">
        {selected === undefined ? <p className="p-4 text-sm text-muted-foreground">Select a thread to open it here.</p> : (
          <ThreadChat key={selected} threadId={selected} variant="compact" className="h-full" />
        )}
      </div>
    </section>
  );
}
