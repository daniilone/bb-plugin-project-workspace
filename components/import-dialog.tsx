// Import SSH FS configs from an exported JSON file (or pasted text). The
// file is parsed client-side with the same shared format helpers the server
// uses; validation errors show here, and the parsed entries (config fields
// plus any `secrets`) are sent to `configs_import` for the server-side
// upsert-by-name merge.
import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Label } from "@/components/ui/label";
import { parseConnectionFile, type ConnectionEntry } from "../lib/connection-file";

export function ImportDialog({
  open,
  onClose,
  onImport,
}: {
  open: boolean;
  onClose: () => void;
  onImport: (configs: ConnectionEntry[]) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setText("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const readFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      setText(String(reader.result ?? ""));
      setError(null);
    };
    reader.onerror = () => setError("Could not read the selected file");
    reader.readAsText(file);
  };

  const submit = async () => {
    let configs: ConnectionEntry[];
    try {
      configs = parseConnectionFile(text);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onImport(configs);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[85vh] w-full max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import SSH FS configs</DialogTitle>
          <DialogDescription>
            Paste the JSON from an export, or choose a file. Configs with the
            same name are replaced; new ones are added. Passwords and key
            paths travel inside the file — treat it like a credentials file
            and keep it safe.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="import-json">Connection JSON</Label>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs"
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="Upload" className="size-3.5" />
              Choose file…
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file !== undefined) readFile(file);
                event.target.value = "";
              }}
            />
          </div>
          <textarea
            id="import-json"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            spellCheck={false}
            placeholder={'{"version":1,"configs":[{"name":"prod","host":"10.0.0.5","user":"deploy"}]}'}
            className="h-44 w-full resize-y rounded-md border border-input bg-background/60 p-2.5 font-mono text-xs leading-relaxed outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Exported files (and <code className="font-mono">bb project-workspace list --json</code> output)
            are accepted. Passwords and passphrases ride along in the file.
          </p>
          {error !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
            >
              <Icon name="AlertCircle" className="mt-px size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={busy || text.trim() === ""}>
            {busy ? (
              <>
                <Icon name="Spinner" className="size-3.5 animate-spin" />
                Importing…
              </>
            ) : (
              "Import"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}