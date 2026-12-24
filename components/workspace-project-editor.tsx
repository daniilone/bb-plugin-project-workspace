import { useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { errorMessage } from "./utils";
import type { WorkspaceProject } from "./workspace-projects";

export type WorkspaceProjectAction =
  | { kind: "create"; target?: { spaceId?: string; environmentId?: string; label: string } }
  | { kind: "rename" | "delete"; project: WorkspaceProject };

type Machine = { id: string; name: string; status: "connected" | "disconnected" };

export function WorkspaceProjectEditor({ action, onClose, onSaved }: {
  action: WorkspaceProjectAction;
  onClose: () => void;
  onSaved: (projectId: string) => void;
}) {
  const sdk = useSdk();
  const [name, setName] = useState(action.kind === "rename" ? action.project.name : "");
  const [path, setPath] = useState("");
  const [machineId, setMachineId] = useState("");
  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [machineError, setMachineError] = useState<string | null>(null);
  const [machineRequest, setMachineRequest] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (action.kind !== "create") return;
    const controller = new AbortController();
    setMachineError(null);
    void sdk.hosts.list({ type: "persistent", signal: controller.signal }).then((items) => {
      if (controller.signal.aborted) return;
      setMachines(items);
      setMachineId(items.find((machine) => machine.status === "connected")?.id ?? "");
    }).catch((cause) => {
      if (!controller.signal.aborted) setMachineError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [action.kind, sdk, machineRequest]);

  const deleting = action.kind === "delete";
  const creating = action.kind === "create";
  const title = creating
    ? (action.target ? `New BB project in ${action.target.label}` : "New BB project")
    : deleting ? "Delete BB project" : "Rename BB project";
  const canSave = !saving && (deleting || (name.trim() !== "" && (!creating || (machineId !== "" && path.trim() !== ""))));

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      if (action.kind === "create") {
        const project = await sdk.projects.create({
          name: name.trim(),
          source: { type: "local_path", hostId: machineId, path: path.trim() },
        });
        onSaved(project.id);
      } else {
        const projectId = action.project.id;
        if (action.kind === "delete") await sdk.projects.delete({ projectId });
        else await sdk.projects.update({ projectId, name: name.trim() });
        onSaved(projectId);
      }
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
            <DialogDescription>
              {creating ? "Choose the machine and folder for this project." : deleting
                ? `Delete “${action.project.name}” and all its threads from BB?`
                : `Change the name of “${action.project.name}” in BB.`}
            </DialogDescription>
          </DialogHeader>
          {!deleting && (
            <label className="block space-y-1 text-sm">
              <span>Project name</span>
              <Input value={name} onChange={(event) => setName(event.target.value)} required disabled={saving} />
            </label>
          )}
          {creating && (
            <>
              <label className="block space-y-1 text-sm">
                <span>Machine</span>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  value={machineId}
                  onChange={(event) => setMachineId(event.target.value)}
                  disabled={saving || machines === null}
                  required
                >
                  <option value="">{machineError !== null ? "Could not load machines" : machines === null ? "Loading machines…" : "Select a machine"}</option>
                  {machines?.map((machine) => (
                    <option key={machine.id} value={machine.id} disabled={machine.status !== "connected"}>
                      {machine.name}{machine.status === "disconnected" ? " (offline)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              {machineError !== null && (
                <div className="space-y-1 text-sm">
                  <p role="alert" className="text-destructive">{machineError}</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => setMachineRequest((request) => request + 1)}>Retry</Button>
                </div>
              )}
              {machines !== null && !machines.some((machine) => machine.status === "connected") && (
                <p className="text-sm text-muted-foreground">Connect a machine in BB to create a project.</p>
              )}
              <label className="block space-y-1 text-sm">
                <span>Folder path</span>
                <Input value={path} onChange={(event) => setPath(event.target.value)} required disabled={saving} />
              </label>
            </>
          )}
          {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={deleting ? "destructive" : "default"} disabled={!canSave}>
              {saving ? "Working…" : creating ? "Create project" : deleting ? "Delete project" : "Save name"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
