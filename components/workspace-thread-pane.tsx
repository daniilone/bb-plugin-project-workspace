import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  experimental_ThreadInfo as ThreadInfo,
  experimental_useRpcQuery as useRpcQuery,
  experimental_ThreadTitleText as ThreadTitleText,
  ThreadChat,
  ThreadTitle,
  useBbNavigate,
  type ExperimentalThread,
} from "@get-bb/plugin-sdk/app";
import { agentTeamRpc, ORCHESTRATOR_ID, type AgentTeam, type MainOrchestrator } from "../lib/agent-team-contract";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { ThreadTeamControls } from "./thread-team";
import { TeamChat } from "./team-chat";
import { uncommittedFilesLabel, WorkspaceThreadChanges } from "./workspace-thread-changes";

export function WorkspaceThreadPane({ projectId, threadId, topic, thread, teams, orchestrators, orchestratorUnavailable }: {
  projectId: string;
  threadId: string;
  topic?: string;
  thread: ExperimentalThread | null;
  orchestratorUnavailable: boolean;
  teams: readonly AgentTeam[];
  orchestrators: readonly MainOrchestrator[];
}) {
  const navigate = useBbNavigate();
  const panelId = useId();
  const pane = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [infoPreference, setInfoPreference] = useState<boolean>();
  const showInfo = infoPreference ?? wide;
  const environment = thread?.environmentId ? { id: thread.environmentId } : null;
  const [teamChatThread, setTeamChatThread] = useState<string>();
  const { data: teamChat } = useRpcQuery({
    contract: agentTeamRpc, pluginId: ORCHESTRATOR_ID, method: "agent_team_chat",
    input: { projectId, threadId }, enabled: thread !== null && !orchestratorUnavailable,
  });
  const showTeamChat = teamChatThread === threadId && teamChat != null;

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    const updateWidth = () => setWide(element.clientWidth >= 768);
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const panel = details.current;
    if (!showInfo || !panel) return;

    // ThreadInfo has no section filter. Keep its Git section as a fallback while
    // the Workspace list loads, and hide only the duplicate once it is ready.
    const updateUncommittedSection = () => {
      const hasWorkspaceList = panel.querySelector("[data-workspace-uncommitted-files]") !== null;
      panel.querySelectorAll<HTMLElement>('[data-bb-plugin="bb--git"] > [data-info-section]').forEach((section) => {
        const heading = section.querySelector("h3");
        const label = heading?.querySelector("button > span") ?? heading;
        if (label?.textContent?.trim() === uncommittedFilesLabel) section.hidden = hasWorkspaceList;
      });
    };
    updateUncommittedSection();
    const observer = new MutationObserver(updateUncommittedSection);
    observer.observe(panel, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [showInfo]);

  return (
    <div ref={pane} className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1">
        <h2 className="mr-auto min-w-0 truncate text-sm font-medium">
          {topic ? <ThreadTitleText title={topic} /> : <ThreadTitle threadId={threadId} />}
        </h2>
        <Button type="button" size="icon" variant="ghost" className="size-8"
          title="Open in BB" aria-label="Open in BB" onClick={() => navigate.toThread(threadId)}>
          <Icon name="ExternalLink" aria-hidden="true" />
        </Button>
        <Button type="button" size="icon" variant={showInfo ? "secondary" : "ghost"} className="size-8"
          title="Thread info" aria-label="Thread info" aria-controls={panelId} aria-expanded={showInfo}
          onClick={() => setInfoPreference(!showInfo)}>
          <Icon name="PanelRight" aria-hidden="true" />
        </Button>
      </header>
      <div className="flex min-h-0 flex-1">
        <div className={cn("min-w-0 flex-1 flex-col", showInfo && !wide ? "hidden" : "flex")}>
          {thread && !orchestratorUnavailable ? <ThreadTeamControls key={`team:${threadId}`} projectId={projectId} threadId={threadId} teams={teams} orchestrators={orchestrators} /> : null}
          {teamChat ? (
            <div className="flex gap-1 border-b border-border px-3 py-1" role="group" aria-label="Conversation view">
              <Button type="button" size="sm" variant={showTeamChat ? "ghost" : "secondary"}
                aria-pressed={!showTeamChat} onClick={() => setTeamChatThread(undefined)}>Thread</Button>
              <Button type="button" size="sm" variant={showTeamChat ? "secondary" : "ghost"}
                aria-pressed={showTeamChat} onClick={() => setTeamChatThread(threadId)}>Team chat</Button>
            </div>
          ) : null}
          <div className={cn("min-h-0 flex-1", showTeamChat ? "hidden" : "flex flex-col")}>
            <ThreadChat key={`chat:${threadId}`} threadId={threadId} variant="full" className="min-h-0 flex-1" />
          </div>
          {showTeamChat ? (
            <TeamChat key={`team-chat:${threadId}:${teamChat.threadId}:${teamChat.teamId}`} projectId={projectId}
              threadId={threadId} name={teamChat.name} leadId={teamChat.threadId}
              messages={teamChat.messages} nextBefore={teamChat.nextBefore} />
          ) : null}
        </div>
        <aside ref={details} id={panelId} aria-label="Thread details" hidden={!showInfo} className={cn(
          "min-h-0 overflow-auto bg-background",
          wide ? "w-80 shrink-0 border-l border-border" : "w-full",
        )}>
          {showInfo ? <>
            {environment ? <WorkspaceThreadChanges environmentId={environment.id} threadId={threadId} /> : null}
            <ThreadInfo key={threadId} threadId={threadId} environment={environment} />
          </> : null}
        </aside>
      </div>
    </div>
  );
}
