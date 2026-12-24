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

export type CredentialChanges = { password?: string | null; passphrase?: string | null };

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
  onSave: (config: SshFsConfig, credentials: CredentialChanges) => Promise<void>;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState("");
  const [group, setGroup] = useState(DEFAULT_GROUP);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [protocol, setProtocol] = useState<"ssh" | "ftp">("ssh");
  const [auth, setAuth] = useState<NonNullable<SshFsConfig["auth"]>>("agent");
  const [port, setPort] = useState("22");
  const [root, setRoot] = useState("/");
  const [keyPath, setKeyPath] = useState("");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initial?.label ?? initial?.name ?? "");
    setGroup(initial?.group ?? groups[0] ?? DEFAULT_GROUP);
    setHost(initial?.host ?? "");
    setUser(initial?.user ?? "");
    setProtocol(initial?.protocol ?? "ssh");
    setAuth(initial?.auth ?? (initial?.keyPath ? "key" : initial?.hasPassword ? "password" : "agent"));
    setPort(String(initial?.port ?? (initial?.protocol === "ftp" ? 21 : 22)));
    setRoot(initial?.root ?? "/");
    setKeyPath(initial?.keyPath ?? "");
    setPassword("");
    setClearPassword(false);
    setPassphrase("");
    setClearPassphrase(false);
    setError(null);
    setSaving(false);
    setTesting(false);
    setTestResult(null);
  }, [open, initial]);

  // A result belongs to the values that produced it; clear it as soon as the
  // form changes so a stale "Connection OK" is never shown for new input.
  useEffect(() => {
    setTestResult(null);
  }, [name, group, host, user, port, root, protocol, auth, keyPath, password, clearPassword, passphrase, clearPassphrase]);

  const mode = protocol === "ftp" ? "password" : auth;
  const credentials = (): CredentialChanges => ({
    ...(mode === "password" && (clearPassword || password !== "") ? { password: clearPassword ? null : password } : {}),
    ...(mode === "key" && (clearPassphrase || passphrase !== "") ? { passphrase: clearPassphrase ? null : passphrase } : {}),
  });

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
    const parsedPort = Number(port);
    if (port.trim() !== "" && !(Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535)) {
      setError("Port must be a number between 1 and 65535");
      return null;
    }
    if (user.trim() === "") {
      setError("User is required");
      return null;
    }
    if (mode === "key" && keyPath.trim() === "") {
      setError("Key path is required");
      return null;
    }
    return {
      name: initial?.name ?? name.trim(),
      ...(initial && initial.name !== name.trim() ? { label: name.trim() } : {}),
      protocol,
      auth: mode,
      group: trimmedGroup,
      host: host.trim(),
      ...(user.trim() === "" ? {} : { user: user.trim() }),
      ...(port.trim() === "" ? {} : { port: parsedPort }),
      root: root.trim() === "" ? "/" : root.trim(),
      ...(mode === "key" ? { keyPath: keyPath.trim() } : {}),
    };
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const config = buildConfig();
    if (config === null) return;
    setError(null);
    setSaving(true);
    try {
      await onSave(config, credentials());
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
        ...credentials(),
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
          <DialogTitle>{initial === null ? "Add server" : "Edit server"}</DialogTitle>
          <DialogDescription>Configure access to a remote directory.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="cfg-name">Name</Label>
            <Input id="cfg-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Production" />
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="cfg-host">Host</Label>
              <Input id="cfg-host" value={host} onChange={(event) => setHost(event.target.value)} placeholder="server.example.com" autoComplete="off" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cfg-port">Port</Label>
              <Input id="cfg-port" type="number" min={1} max={65535} value={port} onChange={(event) => setPort(event.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="cfg-protocol">Protocol</Label>
              <select id="cfg-protocol" className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm" value={protocol} onChange={(event) => {
                const next = event.target.value as typeof protocol;
                if (port === (protocol === "ftp" ? "21" : "22")) setPort(next === "ftp" ? "21" : "22");
                setProtocol(next);
              }}>
                <option value="ssh">SSH / SFTP</option>
                <option value="ftp">FTP</option>
              </select>
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="cfg-auth">Authentication</Label>
              <select id="cfg-auth" className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm" disabled={protocol === "ftp"} value={mode}
                onChange={(event) => setAuth(event.target.value as typeof auth)}>
                <option value="password">Password</option>
                {protocol === "ssh" && <option value="key">Private key</option>}
                {protocol === "ssh" && <option value="agent">SSH agent</option>}
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cfg-user">User</Label>
            <Input id="cfg-user" value={user} onChange={(event) => setUser(event.target.value)} autoComplete="off" />
          </div>
          {mode === "key" && (
            <div className="space-y-1.5">
              <Label htmlFor="cfg-key">Key path</Label>
              <Input id="cfg-key" value={keyPath} onChange={(event) => setKeyPath(event.target.value)} placeholder="~/.ssh/id_ed25519" autoComplete="off" />
            </div>
          )}
          {mode !== "agent" && (() => {
            const keyMode = mode === "key";
            const id = keyMode ? "cfg-passphrase" : "cfg-password";
            const label = keyMode ? "Passphrase" : "Password";
            const saved = keyMode ? initial?.hasPassphrase : initial?.hasPassword;
            const cleared = keyMode ? clearPassphrase : clearPassword;
            const setCleared = keyMode ? setClearPassphrase : setClearPassword;
            const setValue = keyMode ? setPassphrase : setPassword;
            return (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={id}>{label}</Label>
                  {saved && <Button type="button" variant="ghost" size="sm" className="h-6 text-xs" onClick={() => {
                    setCleared(!cleared);
                    setValue("");
                  }}>{cleared ? "Keep saved credential" : `Clear saved ${label.toLowerCase()}`}</Button>}
                </div>
                <Input id={id} type="password" value={keyMode ? passphrase : password} onChange={(event) => {
                  setValue(event.target.value);
                  setCleared(false);
                }} placeholder={saved && !cleared ? "Leave blank to keep the saved value" : undefined} autoComplete="new-password" />
              </div>
            );
          })()}
          <div className="space-y-1.5">
            <Label htmlFor="cfg-root">Root directory</Label>
            <Input id="cfg-root" value={root} onChange={(event) => setRoot(event.target.value)} placeholder="/srv/app or ~/code" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cfg-group">Group</Label>
            <Input id="cfg-group" list="cfg-group-options" value={group} onChange={(event) => setGroup(event.target.value)} autoComplete="off" />
            <datalist id="cfg-group-options">
              {groups.map((option) => <option key={option} value={option} />)}
            </datalist>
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