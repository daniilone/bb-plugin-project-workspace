import { useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  defaultSpaceForHierarchy,
  environmentsForSpace,
  type HierarchyAction,
  type ThreadDisposal,
  type WorkspaceEnvironment,
  type WorkspaceHierarchy,
  type WorkspaceSpace,
} from "../lib/workspace-hierarchy";
import { errorMessage } from "./utils";
import type { WorkspaceProject } from "./workspace-projects";

export type HierarchyDialogAction =
  | { kind: "create_space" }
  | { kind: "rename_space"; space: WorkspaceSpace }
  | { kind: "delete_space"; space: WorkspaceSpace; environmentCount: number; projectCount: number }
  | { kind: "create_environment"; space: WorkspaceSpace }
  | { kind: "rename_environment"; environment: WorkspaceEnvironment; spaceName: string }
  | { kind: "delete_environment"; environment: WorkspaceEnvironment; spaceName: string; projectCount: number }
  | { kind: "move_project"; project: WorkspaceProject; currentTargetId: string | null };

type Machine = { id: string; name: string; status: "connected" | "disconnected" };

export function HierarchyDialog({
  action,
  hierarchy,
  onMutate,
  onClose,
  onCompleted,
}: {
  action: HierarchyDialogAction;
  hierarchy: WorkspaceHierarchy;
  onMutate: (mutation: HierarchyAction) => Promise<unknown>;
  onClose: () => void;
  onCompleted?: (result: { kind: HierarchyDialogAction["kind"] }) => void;
}) {
  const sdk = useSdk();
  const initialName = action.kind === "rename_space"
    ? action.space.name
    : action.kind === "rename_environment"
      ? action.environment.name
      : "";
  const [name, setName] = useState(initialName);
  const [hostId, setHostId] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [threadDisposal, setThreadDisposal] = useState<ThreadDisposal>("archive");
  const defaultSpace = defaultSpaceForHierarchy(hierarchy);
  const [targetId, setTargetId] = useState<string>(
    action.kind === "move_project" ? (action.currentTargetId ?? defaultSpace?.id ?? "") : "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isCreate = action.kind === "create_space" || action.kind === "create_environment";
  const isRename = action.kind === "rename_space" || action.kind === "rename_environment";
  const isDelete = action.kind === "delete_space" || action.kind === "delete_environment";
  const isMove = action.kind === "move_project";

  useEffect(() => {
    if (!isCreate) return;
    const controller = new AbortController();
    void sdk.hosts.list({ type: "persistent", signal: controller.signal }).then((items) => {
      if (controller.signal.aborted) return;
      setMachines(items);
      setHostId(items.find((machine) => machine.status === "connected")?.id ?? items[0]?.id ?? "");
    }).catch(() => {
      if (!controller.signal.aborted) setMachines([]);
    });
    return () => controller.abort();
  }, [isCreate, sdk]);

  const title = (() => {
    switch (action.kind) {
      case "create_space": return "New workspace";
      case "rename_space": return "Rename workspace";
      case "delete_space": return "Delete workspace";
      case "create_environment": return `New environment in ${action.space.name}`;
      case "rename_environment": return "Rename environment";
      case "delete_environment": return "Delete environment";
      case "move_project": return `Move “${action.project.name}”`;
    }
  })();

  const description = (() => {
    switch (action.kind) {
      case "create_space":
        return "A workspace groups projects and optional environments (like dev and prod), and has its own threads with access to all nested project folders.";
      case "rename_space":
        return `Change the name of “${action.space.name}”.`;
      case "delete_space":
        return `Remove “${action.space.name}”${action.environmentCount > 0 ? ` and its ${action.environmentCount} environment(s)` : ""}? ${action.projectCount > 0 ? `${action.projectCount} assigned project(s) will be moved to Other Projects and will not be deleted.` : "No projects are assigned to this workspace."}`;
      case "create_environment":
        return `Add an environment (e.g. dev, prod) inside “${action.space.name}”. Its threads automatically see all projects placed inside it.`;
      case "rename_environment":
        return `Change the name of “${action.environment.name}” in ${action.spaceName}.`;
      case "delete_environment":
        return `Remove “${action.environment.name}” from ${action.spaceName}? ${action.projectCount > 0 ? `${action.projectCount} assigned project(s) will be moved to Other Projects and will not be deleted.` : "No projects are assigned to this environment."}`;
      case "move_project":
        return "Choose which workspace or environment this project belongs to.";
    }
  })();

  const canSave = !saving && (
    isDelete
    || isMove
    || name.trim() !== ""
  );

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      let mutation: HierarchyAction;
      switch (action.kind) {
        case "create_space":
          mutation = {
            action: "create_space",
            name: name.trim(),
            ...(hostId ? { hostId } : {}),
            ...(rootPath.trim() ? { rootPath: rootPath.trim() } : {}),
          };
          break;
        case "rename_space":
          mutation = { action: "rename_space", spaceId: action.space.id, name: name.trim() };
          break;
        case "delete_space":
          mutation = { action: "delete_space", spaceId: action.space.id, threadDisposal };
          break;
        case "create_environment":
          mutation = {
            action: "create_environment",
            spaceId: action.space.id,
            name: name.trim(),
            ...(hostId ? { hostId } : {}),
            ...(rootPath.trim() ? { rootPath: rootPath.trim() } : {}),
          };
          break;
        case "rename_environment":
          mutation = { action: "rename_environment", environmentId: action.environment.id, name: name.trim() };
          break;
        case "delete_environment":
          mutation = { action: "delete_environment", environmentId: action.environment.id, threadDisposal };
          break;
        case "move_project":
          mutation = targetId === ""
            ? { action: "assign_project", projectId: action.project.id, environmentId: null, spaceId: null }
            : targetId.startsWith("spc_")
              ? { action: "assign_project", projectId: action.project.id, spaceId: targetId }
              : { action: "assign_project", projectId: action.project.id, environmentId: targetId };
          break;
      }
      await onMutate(mutation);
      onCompleted?.({ kind: action.kind });
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          {(isCreate || isRename) && (
            <label className="block space-y-1 text-sm">
              <span>{action.kind.includes("space") ? "Workspace name" : "Environment name"}</span>
              <Input
                autoFocus
                value={name}
                placeholder={action.kind.includes("space") ? "e.g. Global Product" : "e.g. dev, prod"}
                maxLength={160}
                onChange={(event) => setName(event.target.value)}
                required
                disabled={saving}
              />
            </label>
          )}

          {isCreate && (
            <details className="rounded-md border border-border px-3 py-2 text-xs">
              <summary className="cursor-pointer select-none font-medium text-muted-foreground">
                Machine &amp; root folder (optional)
              </summary>
              <div className="mt-3 space-y-3">
                <label className="block space-y-1 text-sm">
                  <span>Machine</span>
                  <select
                    className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                    value={hostId}
                    onChange={(event) => setHostId(event.target.value)}
                    disabled={saving || machines === null}
                  >
                    <option value="">{machines === null ? "Loading machines…" : "Automatic"}</option>
                    {machines?.map((machine) => (
                      <option key={machine.id} value={machine.id} disabled={machine.status !== "connected"}>
                        {machine.name}{machine.status === "disconnected" ? " (offline)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1 text-sm">
                  <span>Root folder path</span>
                  <Input
                    value={rootPath}
                    placeholder="Automatic scope folder"
                    onChange={(event) => setRootPath(event.target.value)}
                    disabled={saving}
                  />
                </label>
              </div>
            </details>
          )}

          {isDelete && (
            <fieldset className="space-y-2 text-sm">
              <legend className="font-medium">Scope threads</legend>
              <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-2.5">
                <input
                  type="radio"
                  name="threadDisposal"
                  value="archive"
                  checked={threadDisposal === "archive"}
                  onChange={() => setThreadDisposal("archive")}
                  disabled={saving}
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-medium">Archive threads (keep in BB)</span>
                  <span className="block text-xs text-muted-foreground">Active threads of this scope are archived and stay searchable in BB.</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-2.5">
                <input
                  type="radio"
                  name="threadDisposal"
                  value="delete"
                  checked={threadDisposal === "delete"}
                  onChange={() => setThreadDisposal("delete")}
                  disabled={saving}
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-medium text-destructive">Delete scope threads permanently</span>
                  <span className="block text-xs text-muted-foreground">Deletes the service BB project and all threads created directly in this scope.</span>
                </span>
              </label>
            </fieldset>
          )}

          {isMove && (
            <label className="block space-y-1 text-sm">
              <span>Workspace or environment</span>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                value={targetId}
                onChange={(event) => setTargetId(event.target.value)}
                disabled={saving}
              >
                {!defaultSpace && <option value="">Unassigned</option>}
                {hierarchy.spaces.map((space) => {
                  const envs = environmentsForSpace(hierarchy, space.id);
                  return (
                    <optgroup key={space.id} label={space.name}>
                      <option value={space.id}>{space.name} (workspace root)</option>
                      {envs.map((env) => (
                        <option key={env.id} value={env.id}>{env.name}</option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
            </label>
          )}

          {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={isDelete ? "destructive" : "default"} disabled={!canSave}>
              {saving ? "Working…" : isCreate ? "Create" : isRename ? "Save" : isDelete ? "Delete" : "Move"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
