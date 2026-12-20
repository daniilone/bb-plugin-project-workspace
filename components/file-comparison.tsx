import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_Diff as Diff, experimental_SourceCode as SourceCode, experimental_useCodeTheme, experimental_usePluginId, useRpc } from "@get-bb/plugin-sdk/app";
import { structuredPatch, formatPatch } from "diff";
import { useWorkspaceToast } from "./workspace-toast";
import { MAX_FILE_BYTES } from "../contract";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { errorMessage, parentRel } from "./utils";
import { copyRemoteToLocal, downloadUrl, lookupLocalDirectory, type LocalFolderHandle, type LocalFileHandle } from "./local-files";
import { runDownload, uploadWithProgress } from "./upload-store";
import { RemoteCodeEditor, type EditorRevealTarget } from "./code-editor";
import { clearDirtyDraft, getDirtyDraft } from "./draft-store";
import { ConfirmDialog } from "./confirm-dialog";
import { useProjectGitFile, type ProjectGitFile } from "./git-file-data";
import { GitFileDiff, GitFileEditor } from "./git-file-view";

export interface FileComparisonTarget {
  name: string;
  git?: ProjectGitFile;
  localFile?: LocalFileHandle;
  localRoot?: LocalFolderHandle | null;
  relative?: string;
  server?: { mount: string; path: string };
  initialView: "local" | "server" | "diff";
}

async function resolveLocalFile(target: FileComparisonTarget): Promise<LocalFileHandle | null> {
  if (target.localFile !== undefined) return target.localFile;
  if (target.localRoot == null || target.relative === undefined) return null;
  const directory = await lookupLocalDirectory(target.localRoot, parentRel(target.relative));
  return directory === null ? null : directory.getFileHandle(target.name);
}

type FilePreview =
  | { kind: "loading" | "missing" | "unavailable" | "binary" | "large" }
  | { kind: "text"; text: string }
  | { kind: "error"; message: string };

async function readLocalFile(target: FileComparisonTarget): Promise<FilePreview> {
  try {
    if (target.localFile === undefined && target.localRoot == null) return { kind: "unavailable" };
    const handle = await resolveLocalFile(target);
    if (handle === null) return { kind: "missing" };
    const file = await handle.getFile();
    if (file.size > MAX_FILE_BYTES) return { kind: "large" };
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) return { kind: "binary" };
    try {
      return { kind: "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {
      return { kind: "binary" };
    }
  } catch (cause) {
    if (cause instanceof DOMException && (cause.name === "NotFoundError" || cause.name === "TypeMismatchError")) return { kind: "missing" };
    return { kind: "error", message: errorMessage(cause) };
  }
}

function Preview({ file, path }: { file: FilePreview; path: string }) {
  if (file.kind === "text") return <SourceCode path={path} content={file.text} />;
  let message: string;
  switch (file.kind) {
    case "loading": message = "Loading file…"; break;
    case "missing": message = "No file at this path."; break;
    case "unavailable": message = "Open the matching folder or connect the server to view this side."; break;
    case "binary": message = "Binary file. Text preview is unavailable."; break;
    case "large": message = "Text preview is limited to files of up to 4 MiB."; break;
    case "error": message = file.message; break;
  }
  return <p className="p-4 text-sm text-muted-foreground" role="status">{message}</p>;
}

export type ComparableFileView = FileComparisonTarget["initialView"] | "git";

export function ComparableFile({ projectId, target, excluded = false, onDirty, onFilesChanged, inlineView, reveal }: {
  projectId?: string;
  target: FileComparisonTarget;
  reveal?: EditorRevealTarget;
  excluded?: boolean;
  onDirty: (dirty: boolean) => void;
  onFilesChanged: () => void;
  inlineView?: { view: ComparableFileView; select: (view: ComparableFileView) => void };
}) {
  const toast = useWorkspaceToast(true);
  const rpc = useRpc<typeof rpcContract>();
  const pluginId = experimental_usePluginId();
  const codeTheme = experimental_useCodeTheme();
  const compact = useIsCompactViewport();
  const [dialogView, setDialogView] = useState<ComparableFileView>(target.initialView);
  const view = inlineView?.view ?? dialogView;
  const setView = inlineView?.select ?? setDialogView;
  const [local, setLocal] = useState<FilePreview>({ kind: "loading" });
  const [remote, setRemote] = useState<FilePreview>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const gitResult = useProjectGitFile(target.git, refresh);
  const revision = gitResult?.revision;
  const [draft, setDraft] = useState<string | null>(null);
  const [serverDraft, setServerDraft] = useState<string | null>(() =>
    inlineView !== undefined && target.server !== undefined
      ? getDirtyDraft(target.server.mount, target.server.path)?.content ?? null
      : null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"upload" | "download" | "reload" | "save-server" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const dirty = draft !== null && local.kind === "text" && draft !== local.text;
  const serverDirty = serverDraft !== null && remote.kind === "text" && serverDraft !== remote.text;
  const hasChanges = dirty || serverDirty;
  const onDirtyRef = useRef(onDirty);
  onDirtyRef.current = onDirty;
  useEffect(() => { onDirtyRef.current(hasChanges); }, [hasChanges]);

  useEffect(() => {
    let active = true;
    setLocal({ kind: "loading" });
    setRemote({ kind: "loading" });
    void readLocalFile(target).then((file) => { if (active) setLocal(file); });
    if (target.server === undefined) setRemote({ kind: "unavailable" });
    else void rpc.call("fs_read", target.server).then((file) => {
      if (!active) return;
      setRemote(file.isBinary ? { kind: "binary" } : { kind: "text", text: file.content });
    }).catch((cause) => {
      if (!active) return;
      const message = errorMessage(cause);
      if (message.endsWith(": not found")) setRemote({ kind: "missing" });
      else if (/too large|exceeds|max \d+/i.test(message)) setRemote({ kind: "large" });
      else setRemote({ kind: "error", message });
    });
    return () => { active = false; };
  }, [target, rpc, refresh]);

  const path = target.git?.path ?? target.relative ?? target.name;
  const reload = () => {
    setDraft(null);
    setServerDraft(null);
    if (inlineView !== undefined && target.server !== undefined) clearDirtyDraft(target.server.mount, target.server.path);
    setActionError(null);
    setLocal({ kind: "loading" });
    setRemote({ kind: "loading" });
    setRefresh((value) => value + 1);
  };

  const saveLocal = async () => {
    if (!dirty || draft === null || local.kind !== "text" || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const handle = await resolveLocalFile(target);
      if (handle === null) throw new Error("The local file was removed.");
      const latest = await readLocalFile(target);
      if (latest.kind !== "text" || latest.text !== local.text) throw new Error("The local file changed on disk. Reload it before saving.");
      const writer = (await handle.createWritable()).getWriter();
      try {
        await writer.write(new TextEncoder().encode(draft));
        await writer.close();
      } catch (cause) {
        await writer.abort().catch(() => {});
        throw cause;
      } finally {
        writer.releaseLock();
      }
      setLocal({ kind: "text", text: draft });
      onFilesChanged();
      toast.success(`Saved ${path} locally`);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveServer = async () => {
    if (!serverDirty || serverDraft === null || target.server === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await rpc.call("fs_write", { ...target.server, content: serverDraft });
      setRemote({ kind: "text", text: serverDraft });
      clearDirtyDraft(target.server.mount, target.server.path);
      onFilesChanged();
      toast.success(`Saved ${path} to the server`);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const requestServerSave = () => {
    if (serverDirty && !busy) setConfirm("save-server");
  };

  const exists = (file: FilePreview) => file.kind === "text" || file.kind === "binary" || file.kind === "large";
  const canUpload = !excluded && target.server !== undefined && exists(local) && (exists(remote) || remote.kind === "missing");
  const canDownload = !excluded && target.server !== undefined && target.localRoot != null && target.relative !== undefined && exists(remote) && (exists(local) || local.kind === "missing");
  const transfer = async (direction: "upload" | "download", replace: boolean) => {
    if (busy || excluded || target.server === undefined) return;
    setBusy(true);
    setActionError(null);
    try {
      const server = target.server;
      if (direction === "upload") {
        const handle = await resolveLocalFile(target);
        if (handle === null) throw new Error("The local file is unavailable.");
        await uploadWithProgress({ pluginId, projectId, mount: server.mount, target: parentRel(server.path), file: await handle.getFile(), createOnly: !replace });
      } else {
        if (target.localRoot == null || target.relative === undefined) return;
        const directory = await lookupLocalDirectory(target.localRoot, parentRel(target.relative), true);
        if (directory === null) throw new Error("The local folder is unavailable.");
        await runDownload({ mount: server.mount, projectId, name: target.name, path: server.path, target: parentRel(target.relative) }, (progress) =>
          copyRemoteToLocal(directory, target.name, downloadUrl(pluginId, server.mount, server.path), replace ? "replace" : "create", progress));
      }
      reload();
      onFilesChanged();
      toast.success(direction === "upload" ? `Uploaded ${path} to the server` : `Downloaded ${path} to the project folder`);
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) setActionError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const patch = useMemo(() => {
    if ((local.kind !== "text" && local.kind !== "missing") || (remote.kind !== "text" && remote.kind !== "missing")) return null;
    const localText = local.kind === "text" ? local.text : "";
    const serverText = remote.kind === "text" ? remote.text : "";
    if (localText === serverText) return { localText, serverText, text: "", identical: local.kind === remote.kind };
    const parsed = structuredPatch(
      local.kind === "missing" ? "/dev/null" : path,
      remote.kind === "missing" ? "/dev/null" : path,
      localText, serverText, undefined, undefined, { context: 3, timeout: 350 },
    );
    return { localText, serverText, text: parsed ? formatPatch(parsed) : null, identical: false };
  }, [local, remote, path]);

  const editor = local.kind === "text" ? {
    reveal, contentLoaded: true,
    value: draft ?? local.text, path, ariaLabel: `${inlineView === undefined && draft === null ? "View" : "Edit"} local ${path}`,
    theme: codeTheme.theme, themeMode: codeTheme.mode, readOnly: busy || (inlineView === undefined && draft === null), showSearchButton: inlineView !== undefined,
    onChange: (text: string) => {
      setDraft(text);
      onDirtyRef.current(text !== local.text || serverDirty);
    },
    onSave: () => void saveLocal(),
  } : null;
  const showGit = target.git !== undefined && revision?.kind !== "outside";

  return (
    <>
      {inlineView !== undefined && target.server !== undefined && (
        <div className="shrink-0 truncate border-b border-border px-3 py-1 font-mono text-xs"
          title={`${target.server.mount}:/${target.server.path}`}>
          {`${target.server.mount}:/${target.server.path}`}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2" aria-label="File view">
        {([["local", "Local"], ["diff", "Differences"], ["server", "Server"]] as const)
          .filter(([id]) => target.relative !== undefined || (id === "local"
            ? target.localFile !== undefined || inlineView === undefined
            : target.server !== undefined && (id === "server" || inlineView === undefined)))
          .map(([id, title]) => (
          <Button key={id} variant={view === id ? "secondary" : "ghost"} size="sm" aria-pressed={view === id} onClick={() => setView(id)}>
            {title}
          </Button>
        ))}
        {showGit ? <Button variant={view === "git" ? "secondary" : "ghost"} size="sm" aria-pressed={view === "git"} onClick={() => setView("git")}>Git diff</Button> : null}
        {local.kind === "text" && view === "local" ? (
          draft === null && inlineView === undefined ? <Button variant="outline" size="sm" onClick={() => setDraft(local.text)}>Edit local file</Button> : (
            <Button size="sm" disabled={!dirty || busy} onClick={() => void saveLocal()}>Save local file</Button>
          )
        ) : null}
        {inlineView !== undefined && view === "server" && remote.kind === "text" && (
          <Button size="sm" disabled={!serverDirty || busy} onClick={requestServerSave}>Save server file</Button>
        )}
        {(target.relative !== undefined || (target.server !== undefined && inlineView === undefined)) && (
          <Button variant="outline" size="sm" disabled={!canUpload || hasChanges || busy} onClick={() => exists(remote) ? setConfirm("upload") : void transfer("upload", false)}>Upload to server</Button>
        )}
        {target.relative !== undefined && (
          <Button variant="outline" size="sm" disabled={!canDownload || hasChanges || busy} onClick={() => exists(local) ? setConfirm("download") : void transfer("download", false)}>Download to local</Button>
        )}
        <Button className="ml-auto" variant="outline" size="sm" disabled={busy} onClick={() => hasChanges ? setConfirm("reload") : reload()}>Reload file</Button>
      </div>
      {actionError === null ? null : <p role="alert" className="border-b border-border px-3 py-2 text-sm text-destructive">{actionError}</p>}
      <div className="min-h-0 flex-1 overflow-auto">
        {view === "local" ? editor !== null && revision?.kind === "text" ? (
          <GitFileEditor revision={revision} {...editor} />
        ) : editor !== null && (inlineView !== undefined || draft !== null) ? (
          <RemoteCodeEditor {...editor} />
        ) : <Preview file={local} path={path} /> : view === "git" ? revision?.kind === "text" && editor !== null ? (
          <GitFileDiff path={path} value={editor.value} revision={revision} dirty={dirty} />
        ) : (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            {gitResult === undefined ? "Loading Git information…" : gitResult.error ?? (
              revision?.kind === "ignored" ? "Git ignores this file." :
              revision?.kind === "outside" ? "This folder is outside Git." :
              local.kind === "loading" ? "Loading file…" :
              local.kind === "error" ? local.message : "The Git text diff is unavailable for this file."
            )}
          </p>
        ) : view === "server" ? inlineView !== undefined && remote.kind === "text" ? (
          <RemoteCodeEditor
            key="server"
            value={serverDraft ?? remote.text}
            path={target.server?.path ?? path}
            ariaLabel={`Edit server ${path}`}
            theme={codeTheme.theme}
            themeMode={codeTheme.mode}
            readOnly={busy}
            showSearchButton
            reveal={reveal}
            contentLoaded
            onChange={(text) => {
              setServerDraft(text);
              onDirtyRef.current(text !== remote.text || dirty);
            }}
            onSave={requestServerSave}
          />
        ) : <Preview file={remote} path={path} /> : patch?.text ? (
          <>
            <div className="grid grid-cols-1 gap-1 border-b border-border bg-muted px-4 py-2 text-xs font-medium md:grid-cols-2">
              <span>{compact ? "− Local" : "Local"}</span><span>{compact ? "+ Server" : "Server"}</span>
            </div>
            <Diff
              path={path}
              patch={patch.text}
              view={compact ? "unified" : "split"}
              overflow={compact ? "wrap" : "scroll"}
              experimental_fullFileContents={{ old: { path, content: patch.localText }, new: { path, content: patch.serverText } }}
            />
          </>
        ) : patch !== null ? (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            {patch.identical ? "Both files are identical." : patch.text === null ? "These files differ, but the line comparison timed out." : "The empty file exists on one side only."}
          </p>
        ) : (
          <div className="grid grid-cols-1 divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
            <section aria-label="Local version" className="min-w-0"><h3 className="px-4 pt-3 text-xs font-medium">Local</h3><Preview file={local} path={path} /></section>
            <section aria-label="Server version" className="min-w-0"><h3 className="px-4 pt-3 text-xs font-medium">Server</h3><Preview file={remote} path={path} /></section>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "reload" ? (serverDirty ? "Discard unsaved changes?" : "Discard unsaved local changes?")
          : confirm === "save-server" ? "Save changes to the server?"
          : confirm === "upload" ? "Replace server file?" : "Replace local file?"}
        description={confirm === "save-server" && target.server ? `${target.server.mount}:/${target.server.path}` : confirm === "reload" ? undefined : path}
        confirmLabel={confirm === "reload" ? "Discard changes" : confirm === "save-server" ? "Save to server" : "Replace file"}
        confirmVariant={confirm === "save-server" ? "default" : "destructive"}
        onConfirm={() => {
          if (confirm === "reload") reload();
          else if (confirm === "save-server") void saveServer();
          else if (confirm !== null) void transfer(confirm, true);
        }}
        onClose={() => setConfirm(null)}
      />
    </>
  );
}

export function FileComparisonDialog({ target, onClose, onFilesChanged }: {
  target: FileComparisonTarget | null;
  onClose: () => void;
  onFilesChanged: () => void;
}) {
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  return (
    <>
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) { if (dirty) setDiscard(true); else onClose(); } }}>
      <DialogContent className="flex h-[85dvh] w-full max-w-none flex-col gap-0 overflow-hidden p-0 md:w-[95vw] md:max-w-[90rem]">
        <DialogHeader className="max-h-[20%] shrink-0 overflow-y-auto border-b border-border p-4 pr-10">
          <DialogTitle className="break-all font-mono">{target?.git?.path ?? target?.relative ?? target?.name}</DialogTitle>
          {target?.server ? <DialogDescription className="break-all">{target.server.mount}:/{target.server.path}</DialogDescription> : null}
        </DialogHeader>
        {target === null ? null : <ComparableFile key={target.git?.path ?? target.relative ?? target.name} target={target} onDirty={setDirty} onFilesChanged={onFilesChanged} />}
      </DialogContent>
    </Dialog>
    <ConfirmDialog open={discard} title="Discard unsaved local changes?" confirmLabel="Discard changes" onConfirm={() => { setDirty(false); onClose(); }} onClose={() => setDiscard(false)} />
    </>
  );
}
