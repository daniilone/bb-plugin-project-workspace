import {
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcKeyedQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { bbGitPlugin, bbGitStatusContract, type BbGitFileChanges } from "@/lib/git-contract";
import { FileTypeIcon } from "./file-type-icon";

export const uncommittedFilesLabel = "Uncommitted files";

export function WorkspaceThreadChanges({ environmentId, threadId }: { environmentId: string; threadId: string }) {
  const navigate = useBbNavigate();
  const status = experimental_useRpcKeyedQuery({
    pluginId: bbGitPlugin, contract: bbGitStatusContract, method: "status", keys: [environmentId],
  }).data?.[environmentId];
  const workspace = status?.outcome === "available" ? status.workspace : undefined;
  if (!workspace || workspace.allChanges.fileCount === 0) return null;

  const { allChanges, workingTree, mergeBase } = workspace;
  return (
    <div className="space-y-2 border-b border-border px-3 py-2"
      data-workspace-uncommitted-files={workingTree.fileCount > 0 ? "" : undefined}>
      <ThreadContextCardRow icon="GitBranch" label="Changes"
        title={`Open changes in BB (${allChanges.fileCount} files)`}
        trailing={allChanges.lineStatsComplete
          ? <DiffTotals additions={allChanges.insertions} deletions={allChanges.deletions} />
          : <span className="text-2xs tabular-nums">{allChanges.fileCount}</span>}
        onClick={() => navigate.toThread(threadId)} />
      <ChangedFiles label={uncommittedFilesLabel} changes={workingTree} environmentId={environmentId} />
      {mergeBase ? <ChangedFiles label="Committed files" changes={mergeBase} environmentId={environmentId} /> : null}
    </div>
  );
}

function ChangedFiles({ label, changes, environmentId }: {
  label: string;
  changes: BbGitFileChanges;
  environmentId: string;
}) {
  const navigate = useBbNavigate();
  if (changes.fileCount === 0) return null;
  return (
    <InfoSection label={label} count={changes.fileCount}
      trailing={changes.lineStatsComplete
        ? <DiffTotals additions={changes.insertions} deletions={changes.deletions} />
        : undefined}>
      <InfoList items={changes.files} getKey={(file) => file.path} renderItem={(file) => {
        const separator = file.path.lastIndexOf("/");
        return <InfoListRow title={file.path} name={file.path.slice(separator + 1)}
          context={separator < 0 ? undefined : file.path.slice(0, separator)}
          leading={<FileTypeIcon name={file.path} />}
          trailing={file.insertions === null || file.deletions === null
            ? <span className="text-2xs">{file.status}</span>
            : <DiffTotals additions={file.insertions} deletions={file.deletions} />}
          onSelect={file.status === "D" ? undefined : () => {
            navigate.experimental_openFilePreview({ target: { kind: "workspace", environmentId, path: file.path }, location: null });
          }} />;
      }} />
    </InfoSection>
  );
}

function DiffTotals({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="whitespace-nowrap text-2xs font-normal tabular-nums">
    <span className="text-diff-added">+{additions.toLocaleString()}</span>{" "}
    <span className="text-diff-removed">−{deletions.toLocaleString()}</span>
  </span>;
}
