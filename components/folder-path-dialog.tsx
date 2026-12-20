import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { errorMessage, joinRel } from "./utils";

export type FolderListing = { folders: string[]; truncated?: boolean };
export type ReadFolders = (path: string) => Promise<FolderListing>;

export function FolderBranch({ name, path, initialPath, selected, choose, readFolders }: {
  name: string;
  path: string;
  initialPath: string;
  selected: string | undefined;
  choose: (path: string) => void;
  readFolders: ReadFolders;
}) {
  const [expanded, setExpanded] = useState(path === "" || initialPath.startsWith(path + "/"));
  const [listing, setListing] = useState<FolderListing>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!expanded || listing !== undefined) return;
    let active = true;
    setError(undefined);
    void readFolders(path).then((result) => {
      if (active) setListing(result);
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [expanded, listing, path, readFolders]);

  return (
    <li>
      <div className="flex min-w-0 items-center">
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0"
          aria-expanded={expanded} aria-label={(expanded ? "Collapse " : "Expand ") + name}
          onClick={() => setExpanded((value) => !value)}>
          <Icon name="ChevronRight" className={cn("size-4", expanded && "rotate-90")} />
        </Button>
        <Button type="button" variant={selected === path ? "secondary" : "ghost"} size="sm"
          className="h-7 min-w-0 flex-1 justify-start px-2" aria-pressed={selected === path} onClick={() => choose(path)}>
          <Icon name="FolderOpen" className="size-4 shrink-0" />
          <span className="truncate">{name}</span>
        </Button>
      </div>
      {expanded && (
        <ul className="ml-3.5 border-l border-border pl-2">
          {listing === undefined && <li className="px-2 py-1 text-xs text-muted-foreground" role={error ? "alert" : "status"}>{error ?? "Loading folders…"}</li>}
          {listing?.folders.length === 0 && <li className="px-2 py-1 text-xs text-muted-foreground">No subfolders</li>}
          {listing?.folders.map((folder) => (
            <FolderBranch key={folder} name={folder} path={joinRel(path, folder)}
              initialPath={initialPath} selected={selected} choose={choose} readFolders={readFolders} />
          ))}
          {listing?.truncated && <li className="px-2 py-1 text-xs text-muted-foreground">More entries are available by typing the path.</li>}
        </ul>
      )}
    </li>
  );
}

export function FolderPathDialog<T extends FolderListing>({ side, initialPath, rootName, parsePath, readFolders, onChoose, onClose }: {
  side: "local" | "server" | "hybrid";
  initialPath: string;
  rootName: string;
  parsePath: (value: string) => string;
  readFolders: (path: string) => Promise<T>;
  onChoose: (path: string, listing: T) => void | Promise<void>;
  onClose: () => void;
}) {
  const [input, setInput] = useState(initialPath || ".");
  const [selected, setSelected] = useState<string | undefined>(initialPath);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError(undefined);
    try {
      const path = selected ?? parsePath(input);
      setBusy(true);
      const listing = await readFolders(path);
      await onChoose(path, listing);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="w-full max-w-md">
        <DialogHeader>
          <DialogTitle>{side === "server" ? "Go to server folder" : side === "hybrid" ? "Go to mapped folder" : "Go to local folder"}</DialogTitle>
          <DialogDescription>Enter a path from the root or select a folder below.</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => void submit(event)}>
          <Input autoFocus value={input} aria-label="Go to path" aria-invalid={error !== undefined}
            spellCheck={false} disabled={busy} onChange={(event) => {
              setInput(event.target.value);
              setSelected(undefined);
              setError(undefined);
            }} />
          {error !== undefined && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <ul className="max-h-64 overflow-auto rounded-md border border-border p-1" aria-label="Folders">
            <FolderBranch name={rootName} path="" initialPath={initialPath} selected={selected}
              readFolders={readFolders} choose={(path) => {
                if (busy) return;
                setSelected(path);
                setInput(path || ".");
                setError(undefined);
              }} />
          </ul>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Go</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
