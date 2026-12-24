import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PROJECT_WORKSPACE_ROUTE, localMappingPathSchema, projectFoldersSchema, type ConfigView, type FolderMapping, type ProjectFolders } from "../contract";
export type { FolderMapping } from "../contract";
import { errorMessage, joinRel, parsePathInput } from "./utils";

const bindingsSchema = z.record(z.string(), projectFoldersSchema);
export type ProjectBindings = z.infer<typeof bindingsSchema>;
const bindingsKey = "project-workspace:project-folders";

export function readProjectBindings(): ProjectBindings {
  try {
    const parsed = bindingsSchema.safeParse(JSON.parse(window.localStorage.getItem(bindingsKey) ?? "{}"));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function storeProjectBindings(bindings: ProjectBindings): void {
  window.localStorage.setItem(bindingsKey, JSON.stringify(bindings));
}

export async function projectWorkspace(
  pluginId: string,
  projectId: string,
  settings?: ProjectFolders,
  signal?: AbortSignal,
): Promise<ProjectFolders | null> {
  const params = new URLSearchParams({ project: projectId });
  const url = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${PROJECT_WORKSPACE_ROUTE}?${params}`;
  const response = await fetch(url, settings === undefined ? { signal } : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(settings),
    signal,
  });
  const result = await response.json().catch(() => null) as { workspace?: unknown; error?: string } | null;
  if (!response.ok) throw new Error(result?.error ?? `Could not save project workspace (${response.status})`);
  return result?.workspace == null ? null : projectFoldersSchema.parse(result.workspace);
}

/** Keep each server's mappings when another server becomes active. */
export function activateProjectServer(workspace: ProjectFolders | undefined, mount: string): ProjectFolders {
  if (workspace?.mount === mount) return workspace;
  if (workspace === undefined) return { mount, mappings: [], activeMapping: "" };
  const { otherServers = [], ...active } = workspace;
  const next = otherServers.find((server) => server.mount === mount) ?? {
    mount, mappings: [], activeMapping: "",
  };
  return {
    ...next,
    otherServers: [
      ...otherServers.filter((server) => server.mount !== mount),
      active,
    ],
  };
}

export function mappingRelative(root: string, path: string): string | null {
  if (root === "") return path;
  if (root === path) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

export function mappingPath(root: string, relative: string): string {
  return relative === "" ? root : joinRel(root, relative);
}

export function FolderMappingDialog({
  open, mapping, configs, defaultMount, openServerPath, onClose, onSave,
}: {
  open: boolean;
  mapping: FolderMapping | null;
  configs: ConfigView[];
  defaultMount: string;
  openServerPath: (mount: string) => string;
  onClose: () => void;
  onSave: (mount: string, mapping: FolderMapping) => Promise<void>;
}) {
  const [mount, setMount] = useState("");
  const [name, setName] = useState("");
  const [remote, setRemote] = useState("");
  const [local, setLocal] = useState(".");
  const [excludes, setExcludes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setMount(defaultMount);
    setName(mapping?.name ?? "");
    setRemote(mapping?.remoteRoot ?? openServerPath(defaultMount));
    setLocal(mapping === null ? "." : mapping.localRoot === undefined ? "" : mapping.localRoot || ".");
    setExcludes([
      ...(mapping?.comparisonExcludes ?? []).map((path) => path.startsWith("!") ? `./${path}` : path || "."),
      ...(mapping?.comparisonIncludes ?? []).map((path) => `!${path || "."}`),
    ].join("\n"));
    setError(null);
  }, [open, mapping, defaultMount, openServerPath]);

  const config = configs.find((candidate) => candidate.name === mount);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (config === undefined || name.trim() === "" || saving) return;
    setSaving(true);
    setError(null);
    try {
      const remoteRoot = parsePathInput(remote, config.root ?? "/");
      const legacy = mapping !== null && mapping.localRoot === undefined && local.trim() === "";
      const result = localMappingPathSchema.safeParse(local);
      if (!result.success) {
        setError(result.error.issues[0]?.message ?? "Invalid local folder.");
        return;
      }
      const lines = excludes.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const parsePaths = z.array(localMappingPathSchema).max(128);
      const comparisonExcludes = [...new Set(parsePaths.parse(lines.filter((line) => !line.startsWith("!"))))];
      const comparisonIncludes = [...new Set(parsePaths.parse(lines.filter((line) => line.startsWith("!")).map((line) => {
        const path = line.slice(1).trim();
        if (path === "") throw new Error("Enter a path after !.");
        return path;
      })))];
      await onSave(mount, {
        id: mapping?.id ?? window.crypto.randomUUID(),
        name: name.trim(),
        remoteRoot,
        ...(legacy ? {} : { localRoot: result.data }),
        ...(comparisonExcludes.length === 0 ? {} : { comparisonExcludes }),
        ...(comparisonIncludes.length === 0 ? {} : { comparisonIncludes }),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof z.ZodError ? cause.issues[0]?.message ?? "Invalid comparison rule." : errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mapping === null ? "Add folder mapping" : "Edit folder mapping"}</DialogTitle>
          <DialogDescription>Each mapping pairs a folder inside the project’s source folder with a server folder.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => void save(event)}>
          <div className="space-y-1">
            <Label htmlFor="sshfs-mapping-name">Mapping name</Label>
            <Input id="sshfs-mapping-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="For example, Website" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sshfs-mapping-mount">Project server</Label>
            <select id="sshfs-mapping-mount" className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm" value={mount} onChange={(event) => {
              const next = event.target.value;
              setMount(next);
              setRemote(openServerPath(next));
            }}>
              <option value="">Choose a connection</option>
              {configs.map((item) => <option key={item.name} value={item.name}>{item.label ?? item.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sshfs-mapping-local">Local folder</Label>
            <Input id="sshfs-mapping-local" value={local} onChange={(event) => setLocal(event.target.value)} placeholder="For example, src/assets" aria-describedby="sshfs-mapping-local-hint" />
            <p id="sshfs-mapping-local-hint" className="text-xs text-muted-foreground">
              {mapping !== null && mapping.localRoot === undefined
                ? "Set a local path to enable comparison for this mapping. Use . for the project’s source folder."
                : "Path relative to the project’s source folder. Use . for the source folder itself."}
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sshfs-mapping-root">Server folder</Label>
            <div className="flex gap-2">
              <Input id="sshfs-mapping-root" value={remote} onChange={(event) => setRemote(event.target.value)} placeholder="/ (connection root)" />
              <Button variant="outline" type="button" disabled={config === undefined} onClick={() => setRemote(openServerPath(mount))}>
                Use open folder
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sshfs-mapping-excludes">Exclude from comparison</Label>
            <textarea
              id="sshfs-mapping-excludes"
              value={excludes}
              onChange={(event) => setExcludes(event.target.value)}
              placeholder={"cache\nlogs/debug.log"}
              rows={3}
              className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm"
              aria-describedby="sshfs-mapping-excludes-hint"
            />
            <p id="sshfs-mapping-excludes-hint" className="text-xs text-muted-foreground">
              Enter one relative path per line. A folder rule covers its contents. Prefix a path with ! to include it again.
            </p>
          </div>
          {error === null ? null : <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" type="button" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={saving || config === undefined || name.trim() === ""}>Save mapping</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
