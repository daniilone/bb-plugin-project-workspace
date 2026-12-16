import { useEffect, useRef, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { workspaceGitContract, type GitDestination } from "../lib/git-contract";
import { usePortalScopeProps } from "../lib/portal-scope";
import { isWindowsProjectPath } from "./project-files";
import type { ProjectRepositories } from "./project-repositories";
import { baseName, errorMessage } from "./utils";
import { useWorkspaceToast } from "./workspace-toast";

const pickerClass = "h-6 min-w-0 max-w-40 rounded-md border border-border/80 bg-background/65 text-xs text-foreground shadow-sm hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:h-9";
const branchPrefix = "refs/heads/";

function repositoryForPath(path: string | undefined, repositories: ProjectRepositories) {
  if (path === undefined) return repositories.repository;
  const windows = isWindowsProjectPath(path);
  const normalize = (value: string) => windows ? value.replaceAll("\\", "/").toLowerCase() : value;
  const target = normalize(path);
  let closest: string | undefined;
  for (const { path: candidate } of repositories.choices) {
    const root = normalize(candidate).replace(/\/+$/, "");
    if ((target === root || target.startsWith(root + "/")) && (closest === undefined || candidate.length > closest.length)) {
      closest = candidate;
    }
  }
  return closest;
}

export function LocalRepositoryControls({ repositories, path, onSelectCurrent, onBranchChanged, refresh }: {
  repositories: ProjectRepositories;
  path: string | undefined;
  onSelectCurrent: () => void;
  onBranchChanged: () => void;
  refresh: number;
}) {
  const { checkout, checkouts, choices, destination, selectedPath, selectCheckout, selectRepository, error, reload } = repositories;
  const repository = repositoryForPath(path, repositories);
  const options = checkouts.flatMap((item) => [
    {
      value: JSON.stringify([item.key, ""]),
      title: item.path,
      label: item.label === "Project checkout" || item.label === "Project source"
        ? baseName(item.path.replaceAll("\\", "/")) || item.path : item.label,
      checkoutKey: item.key,
      repository: "",
    },
    ...(item.key === checkout?.key ? choices.map(({ label, path }) => ({
      value: JSON.stringify([item.key, path]), title: path, label: label || baseName(path.replaceAll("\\", "/")),
      checkoutKey: item.key, repository: path,
    })) : []),
  ]);
  const active = options.find((option) => option.checkoutKey === checkout?.key && option.repository === (repository ?? ""));
  const branchDestination = destination?.environmentId === undefined ? destination : {
    projectId: destination.projectId,
    environmentId: destination.environmentId,
    ...(repository === undefined ? {} : { repository }),
  };

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
      <div className="relative flex min-w-0 items-center">
        <Icon name="FolderOpen" aria-hidden="true" className="pointer-events-none absolute left-1.5 size-3.5 text-muted-foreground" />
        <select aria-label="Local repository" title={active?.title} value={active?.value ?? ""}
          className={cn(pickerClass, "appearance-none truncate pl-6 pr-6 disabled:opacity-60")} disabled={options.length === 0}
          onChange={(event) => {
            const next = options.find(({ value }) => value === event.target.value);
            if (next === undefined) return;
            if (next.checkoutKey !== checkout?.key) selectCheckout(next.checkoutKey);
            else if (next.repository !== (selectedPath ?? "")) selectRepository(next.repository);
            else onSelectCurrent();
          }}>
          {active === undefined && <option value="" disabled>Select repository</option>}
          {options.map(({ value, label, title, repository }) => (
            <option key={value} value={value} title={title}>
              {label}{repository === "" && options.some((option) => option.label === label && option.repository !== "") ? " · checkout" : ""}
            </option>
          ))}
        </select>
        <Icon name="ChevronDown" aria-hidden="true" className="pointer-events-none absolute right-1.5 size-3 text-muted-foreground" />
      </div>
      {branchDestination !== undefined && <LocalBranchPicker key={JSON.stringify(branchDestination)}
        destination={branchDestination} onBranchChanged={onBranchChanged} refresh={refresh} />}
      {error !== undefined && (
        <Button variant="ghost" size="icon" className="size-6 pointer-coarse:size-9" aria-label="Retry loading repositories" title={error} onClick={reload}>
          <Icon name="RotateCcw" className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

function LocalBranchPicker({ destination, onBranchChanged, refresh }: {
  destination: GitDestination;
  onBranchChanged: () => void;
  refresh: number;
}) {
  const [open, setOpen] = useState(false);
  const portalScope = usePortalScopeProps();
  const toast = useWorkspaceToast(true);
  const snapshot = experimental_useRpcQuery({ contract: workspaceGitContract, method: "git_snapshot", input: destination });
  const refs = experimental_useRpcQuery({
    contract: workspaceGitContract, method: "git_detail", input: { ...destination, detail: { kind: "refs" } }, enabled: open,
  });
  const mutation = experimental_useRpcMutation({ contract: workspaceGitContract, method: "git_action" });
  const previousRefresh = useRef(refresh);
  const { refetch } = snapshot;
  useEffect(() => {
    if (previousRefresh.current === refresh) return;
    previousRefresh.current = refresh;
    void refetch();
  }, [refresh, refetch]);
  useEffect(() => {
    const reload = () => { void refetch(); };
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [refetch]);

  const branch = snapshot.data?.branch;
  const label = snapshot.error ? "Branch unavailable" : !snapshot.data ? "Loading branch…"
    : !snapshot.data.initialized ? "Outside Git" : branch ?? "Detached HEAD";
  const branches = refs.data?.refs?.filter(({ fullName }) => fullName.startsWith(branchPrefix)) ?? [];
  const changeBranch = async (name: string) => {
    if (name === branch || mutation.isPending || snapshot.data?.operation) return;
    try {
      const result = await mutation.mutate({
        ...destination, action: { kind: "command", command: "switch", value: name },
      });
      if (result.exitCode !== 0) throw new Error(result.output || "Git could not switch branches.");
      onBranchChanged();
    } catch (cause) {
      toast.error(errorMessage(cause));
    }
  };

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger aria-label="Local branch" title={branch ?? label}
        disabled={!snapshot.data?.initialized || mutation.isPending}
        className={cn(pickerClass, "inline-flex items-center gap-1.5 px-1.5 disabled:opacity-60")}>
        <Icon name="GitBranch" aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{label}</span>
        <Icon name="ChevronDown" aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content {...portalScope} align="start" sideOffset={4}
          className="z-50 max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] min-w-44 max-w-[min(24rem,90vw)] overflow-y-auto rounded-md border border-border bg-card p-1 text-foreground shadow-md">
          {refs.error || refs.data === undefined || branches.length === 0 ? (
            <DropdownMenu.Label className="px-2 py-1.5 text-xs text-muted-foreground">
              {refs.error ? "Could not load branches" : refs.data === undefined ? "Loading branches…" : "No local branches"}
            </DropdownMenu.Label>
          ) : (
            <DropdownMenu.RadioGroup value={branch ?? ""} onValueChange={(name) => void changeBranch(name)}>
              {branches.map(({ fullName }) => {
                const name = fullName.slice(branchPrefix.length);
                return (
                  <DropdownMenu.RadioItem key={fullName} value={name} disabled={!!snapshot.data?.operation}
                    className="flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent">
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      <DropdownMenu.ItemIndicator><Icon name="Check" className="size-3.5" /></DropdownMenu.ItemIndicator>
                    </span>
                    <span className="truncate" title={name}>{name}</span>
                  </DropdownMenu.RadioItem>
                );
              })}
            </DropdownMenu.RadioGroup>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
