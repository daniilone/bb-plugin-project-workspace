import { useLayoutEffect, useRef, useState } from "react";
import { Markdown, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { agentTeamRpc, type TeamChatMessage } from "@/lib/agent-team-contract";
import { Button } from "./ui/button";
import { errorMessage } from "./utils";

const messageLabels: Record<TeamChatMessage["kind"], string> = {
  task: "Assignment",
  message: "Message",
  result: "Result",
  error: "Issue",
};

export function TeamChat({ projectId, threadId, name, leadId, messages, nextBefore }: {
  projectId: string;
  threadId: string;
  name: string;
  leadId: string;
  messages: TeamChatMessage[];
  nextBefore: number | null;
}) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof agentTeamRpc>();
  const scroll = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const heightBeforeLoad = useRef<number | null>(null);
  const [history, setHistory] = useState<{ messages: TeamChatMessage[]; nextBefore: number | null }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const displayed = [...new Map([...(history?.messages ?? []), ...messages].map((message) => [message.id, message])).values()]
    .sort((left, right) => left.id - right.id);
  const before = history ? history.nextBefore : nextBefore;

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    if (heightBeforeLoad.current !== null) {
      element.scrollTop += element.scrollHeight - heightBeforeLoad.current;
      heightBeforeLoad.current = null;
    } else if (pinned.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [history, messages]);

  async function loadOlder() {
    if (before === null || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      // Start at the oldest displayed message to keep the stream continuous
      // while new messages push the latest page forward.
      const page = await rpc.call("agent_team_chat", { projectId, threadId, before, limit: 30 });
      if (!page) throw new Error("The team chat is no longer available.");
      heightBeforeLoad.current = scroll.current?.scrollHeight ?? null;
      setHistory({
        messages: [...page.messages, ...displayed],
        nextBefore: page.nextBefore,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section aria-label="Team chat" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
        <h3 className="min-w-0 break-words text-sm font-medium">{name}</h3>
        {leadId !== threadId ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => navigate.toThread(leadId)}>Open team lead</Button>
        ) : null}
      </div>
      <div ref={scroll} onScroll={(event) => {
        const element = event.currentTarget;
        pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {before !== null ? (
          <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void loadOlder()}>
            {loading ? "Loading messages..." : "Load older messages"}
          </Button>
        ) : null}
        {error ? <p role="alert" className="my-2 text-sm text-destructive">{error}</p> : null}
        {displayed.length === 0 ? <p className="text-sm text-muted-foreground">No team messages yet.</p> : (
          <ol className="divide-y divide-border" aria-label="Team messages">
            {displayed.map((entry) => (
              <li key={entry.id} className="min-w-0 space-y-2 py-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{entry.author}</span>
                  {entry.recipient ? <span>to {entry.recipient}</span> : null}
                  <span className={entry.kind === "error" ? "text-destructive" : undefined}>{messageLabels[entry.kind]}</span>
                  <time dateTime={entry.time} title={new Date(entry.time).toLocaleString()}>
                    {new Date(entry.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </time>
                  {entry.threadId !== threadId ? (
                    <button type="button" className="rounded-sm underline underline-offset-2" onClick={() => navigate.toThread(entry.threadId)}>
                      Open thread
                    </button>
                  ) : null}
                </div>
                <Markdown content={entry.text} className="min-w-0 break-words text-sm" />
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
