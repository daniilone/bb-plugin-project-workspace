// Add/edit SSH FS config form. `host` is the host only (the SSH username has
// its own field), names are free-form, and a password can be saved right here
// — it goes to the server-only `secrets` setting via RPC, never into the
// config or the frontend store.
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { ConfigView, SshFsConfig } from "../contract";
import { DEFAULT_GROUP } from "../contract";
import { errorMessage } from "./utils";

export type PasswordAction = { kind: "set"; value: string } | { kind: "clear" };

export function ConfigDialog({
  open,
  initial,
  groups,
  onClose,
  onSave,
}: {
  open: boolean;
  /** Null = adding a new config; a saved config = editing it. */
  initial: ConfigView | null;
  /** Existing group names offered as suggestions. */
  groups: string[];
  onClose: () => void;
  onSave: (config: SshFsConfig, passwordAction?: PasswordAction) => Promise<void>;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState("");
  const [group, setGroup] = useState(DEFAULT_GROUP);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("22");
  const [root, setRoot] = useState("/");
  const [keyPath, setKeyPath] = useState("");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initial?.name ?? "");
    setGroup(initial?.group ?? groups[0] ?? DEFAULT_GROUP);
    setHost(initial?.host ?? "");
    setUser(initial?.user ?? "");
    setPort(initial?.port === undefined ? "22" : String(initial.port));
    setRoot(initial?.root ?? "/");
    setKeyPath(initial?.keyPath ?? "");
    setPassword("");
    setClearPassword(false);
    setError(null);
    setSaving(false);
    setTesting(false);
    setTestResult(null);
  }, [open, initial]);

  // A result belongs to the values that produced it; clear it as soon as the
  // form changes so a stale "Connection OK" is never shown for new input.
  useEffect(() => {
    setTestResult(null);
  }, [name, group, host, user, port, root, keyPath, password, clearPassword]);

  const hasSavedPassword = initial?.hasPassword === true;

  const buildConfig = (): SshFsConfig | null => {
    if (name.trim() === "" || name.trim().length > 100) {
      setError("Name is required (max 100 characters)");
      return null;
    }
    const trimmedGroup = group.trim();
    if (trimmedGroup === "" || trimmedGroup.length > 100) {
      setError("Group is required (max 100 characters)");
      return null;
    }
    if (host.trim() === "") {
      setError("Host is required");
      return null;
    }
    if (host.includes("@")) {
      setError("Host is the host only — put the username in the User field");
      return null;
    }
    const parsedPort = Number.parseInt(port, 10);
    if (port.trim() !== "" && !(Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535)) {
      setError("Port must be a number between 1 and 65535");
      return null;
    }
    return {
      name: name.trim(),
      group: trimmedGroup,
      host: host.trim(),
      ...(user.trim() === "" ? {} : { user: user.trim() }),
      ...(port.trim() === "" ? {} : { port: parsedPort }),
      root: root.trim() === "" ? "/" : root.trim(),
      ...(keyPath.trim() === "" ? {} : { keyPath: keyPath.trim() }),
    };
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const config = buildConfig();
    if (config === null) return;
    let passwordAction: PasswordAction | undefined;
    if (clearPassword) passwordAction = { kind: "clear" };
    else if (password !== "") passwordAction = { kind: "set", value: password };
    setError(null);
    setSaving(true);
    try {
      await onSave(config, passwordAction);
    } catch (cause) {
      setError(errorMessage(cause));
      setSaving(false);
    }
  };

  const test = async () => {
    if (testing) return;
    const config = buildConfig();
    if (config === null) return;
    setError(null);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await rpc.call("mounts_test", {
        name: config.name,
        config,
        // null forces "no password"; omitted reuses the saved secret.
        ...(clearPassword
          ? { password: null }
          : password === ""
            ? {}
            : { password }),
      });
      setTestResult({ ok: true, message: `Connection OK (${result.latencyMs} ms)` });
    } catch (cause) {
      setTestResult({ ok: false, message: errorMessage(cause) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[85vh] w-full max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{initial === null ? "Add SSH FS config" : `Edit ${initial.name}`}</DialogTitle>
          <DialogDescription>
            Mount a remote directory over SSH. File paths in the browser are
            relative to the root below.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Connection
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-host">Host</Label>
              <Input
                id="cfg-host"
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder="10.0.0.5 or my-server.local"
                autoComplete="off"
              />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="cfg-user">User</Label>
                <Input
                  id="cfg-user"
                  value={user}
                  onChange={(event) => setUser(event.target.value)}
                  placeholder="deploy"
                  autoComplete="off"
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="cfg-port">Port</Label>
                <Input
                  id="cfg-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-name">Name</Label>
              <Input
                id="cfg-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="prod"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-group">Group</Label>
              <Input
                id="cfg-group"
                list="cfg-group-options"
                value={group}
                onChange={(event) => setGroup(event.target.value)}
                placeholder="SIT or DEV"
                autoComplete="off"
              />
              <datalist id="cfg-group-options">
                {groups.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Connections with the same group are listed together in the sidebar.
              </p>
            </div>
          </div>

          <div className="space-y-2.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Mount
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-root">Root (mounted directory)</Label>
              <Input
                id="cfg-root"
                value={root}
                onChange={(event) => setRoot(event.target.value)}
                placeholder="/srv/app or ~/code"
                autoComplete="off"
              />
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                File paths in the browser are relative to this directory.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-key">Key path</Label>
              <Input
                id="cfg-key"
                value={keyPath}
                onChange={(event) => setKeyPath(event.target.value)}
                placeholder="~/.ssh/id_ed25519 (optional)"
                autoComplete="off"
              />
            </div>
          </div>

          <div className="space-y-2.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Authentication
            </p>
            <div className="space-y-1.5">
              <div className="flex min-h-5 items-center justify-between gap-2">
                <Label htmlFor="cfg-password">Password</Label>
                {hasSavedPassword ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-xs text-muted-foreground"
                    onClick={() => {
                      setClearPassword(true);
                      setPassword("");
                    }}
                  >
                    Clear saved password
                  </Button>
                ) : null}
              </div>
              <Input
                id="cfg-password"
                type="password"
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setClearPassword(false);
                }}
                placeholder={
                  hasSavedPassword
                    ? "Password saved — leave blank to keep it"
                    : "Server password (optional)"
                }
                autoComplete="new-password"
              />
              {hasSavedPassword && clearPassword ? (
                <p className="text-xs text-muted-foreground">
                  The saved password will be removed on save.
                </p>
              ) : (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  Stored server-side; never written to the config or browser storage.
                </p>
              )}
            </div>
          </div>

          {error === null ? null : (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
            >
              <Icon name="AlertCircle" className="mt-px size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => void test()}
              disabled={testing || saving}
            >
              <Icon
                name={testing ? "Spinner" : "Plug02"}
                className={cn("size-3.5", testing && "animate-spin")}
              />
              {testing ? "Testing…" : "Test connection"}
            </Button>
            {testResult === null ? null : (
              <span
                role="status"
                aria-live="polite"
                className={cn(
                  "flex min-w-0 items-center gap-1 text-xs",
                  testResult.ok
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-destructive",
                )}
              >
                <Icon
                  name={testResult.ok ? "Check" : "AlertCircle"}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 break-words">{testResult.message}</span>
              </span>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? (
                <>
                  <Icon name="Spinner" className="size-3.5 animate-spin" />
                  Saving…
                </>
              ) : initial === null ? (
                "Add"
              ) : (
                "Save"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}