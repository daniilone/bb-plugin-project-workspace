import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { listLocalDirectory, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { errorMessage, joinRel, segmentsRel } from "./utils";

export function ProjectFolderPicker({ root, initialPath, mode, invalid, onChoose, onClose }: {
  root: LocalFolderHandle;
  initialPath: string;
  mode: "move" | "copy";
  invalid: (path: string) => string | undefined;
  onChoose: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState(initialPath);
  const [listing, setListing] = useState<{ path: string; folders?: string[]; error?: string }>();
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const folder = await lookupLocalDirectory(root, path);
        if (folder === null) throw new Error("This folder is unavailable.");
        const entries = await listLocalDirectory(folder);
        if (active) setListing({ path, folders: entries.filter(({ kind }) => kind === "directory").map(({ handle }) => handle.name) });
      } catch (cause) {
        if (active) setListing({ path, error: errorMessage(cause) });
      }
    })();
    return () => { active = false; };
  }, [root, path]);
  const current = listing?.path === path ? listing : undefined;
  const segments = segmentsRel(path);
  const invalidMessage = invalid(path);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="w-full max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "move" ? "Move to folder" : "Copy to folder"}</DialogTitle>
          <DialogDescription>Choose a destination in this project.</DialogDescription>
        </DialogHeader>
        <nav aria-label="Destination path" className="flex flex-wrap gap-1">
          {[root.name, ...segments].map((name, index) => (
            <Button key={index} variant="ghost" size="sm" aria-current={index === segments.length ? "location" : undefined} onClick={() => setPath(segments.slice(0, index).join("/"))}>
              {index > 0 ? <Icon name="ChevronRight" className="size-3" /> : null}
              {name}
            </Button>
          ))}
        </nav>
        <div className="max-h-60 overflow-auto rounded-md border border-border p-1" aria-label="Destination folders">
          {current === undefined ? <p className="p-2 text-sm">Loading folders…</p> : null}
          {current?.error !== undefined ? <p role="alert" className="p-2 text-sm text-destructive">{current.error}</p> : null}
          {current?.folders?.length === 0 ? <p className="p-2 text-sm text-muted-foreground">No subfolders</p> : null}
          {current?.folders?.map((name) => {
            const child = joinRel(path, name);
            return (
              <Button key={name} variant="ghost" className="w-full justify-start" onClick={() => setPath(child)}>
                <Icon name="FolderOpen" className="size-4" />
                <span className="truncate">{name}</span>
              </Button>
            );
          })}
        </div>
        {invalidMessage !== undefined ? <p className="text-sm text-muted-foreground">{invalidMessage}</p> : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={current?.folders === undefined || invalidMessage !== undefined} onClick={() => onChoose(path)}>Continue</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
