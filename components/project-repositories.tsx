import { useCallback, useEffect, useMemo, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { GitDestination } from "@/lib/git-contract";
import { errorMessage } from "./utils";

type Sdk = ReturnType<typeof useSdk>;
type Environment = Awaited<ReturnType<Sdk["environments"]["get"]>>;
type Sources = Awaited<ReturnType<Sdk["projects"]["get"]>>["sources"];
type NestedRepositories = Awaited<ReturnType<Sdk["environments"]["experimental_repos"]>>;

export type ProjectCheckout = {
  key: string;
  label: string;
  path: string;
  hostId: string;
  environmentId?: string;
  sourceId?: string;
  mergeBaseBranch?: string;
};

type Selection = { checkoutKey: string; repository?: string };
type RepositoryLocation = { hostId: string; checkoutPath: string; rootPath: string };

const storageKey = (projectId: string) => `project-workspace:repositories:${projectId}`;
const selectClass = "h-7 min-w-0 max-w-56 rounded-md border border-input bg-background px-2 text-xs";

function readSelection(projectId: string | undefined): Selection | undefined {
  if (!projectId) return undefined;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(projectId)) ?? "null");
    if (typeof value !== "object" || value === null || !("checkoutKey" in value)
      || typeof value.checkoutKey !== "string" || value.checkoutKey === "") return undefined;
    const repository = "repository" in value && typeof value.repository === "string" && value.repository !== ""
      ? value.repository : undefined;
    return { checkoutKey: value.checkoutKey, repository };
  } catch {
    return undefined;
  }
}

function writeSelection(projectId: string, selection: Selection | undefined) {
  try {
    if (selection) window.localStorage.setItem(storageKey(projectId), JSON.stringify(selection));
    else window.localStorage.removeItem(storageKey(projectId));
  } catch {}
}

async function readyEnvironments(sdk: Sdk, projectId: string, signal: AbortSignal) {
  const environments: Environment[] = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    signal.throwIfAborted();
    const page = await sdk.environments.list({ projectId, status: "ready", limit, offset, signal });
    environments.push(...page);
    if (page.length < limit) return environments;
  }
}

function checkoutOptions(sources: Sources, environments: Environment[]) {
  const options = new Map<string, ProjectCheckout>();
  const keyOf = (hostId: string, path: string) => JSON.stringify([hostId, path]);
  for (const source of [...sources].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))) {
    const { path, hostId } = source;
    const key = keyOf(hostId, path);
    if (options.has(key)) continue;
    options.set(key, {
      key, hostId, path, sourceId: source.id,
      label: source.isDefault ? "Project checkout" : "Project source",
    });
  }
  const defaultKey = options.keys().next().value;
  for (const environment of environments) {
    const { path, hostId } = environment;
    if (path === null || environment.lifecycle.phase !== "active") continue;
    const key = keyOf(hostId, path);
    const source = options.get(key);
    if (source?.environmentId !== undefined) continue;
    options.set(key, {
      key, hostId, path, environmentId: environment.id,
      label: environment.name ?? (environment.isWorktree ? "Worktree" : source?.label ?? "Environment"),
      mergeBaseBranch: environment.mergeBaseBranch ?? environment.defaultBranch ?? undefined,
    });
  }
  return {
    options: [...options.values()],
    defaultCheckout: defaultKey === undefined ? undefined : options.get(defaultKey),
  };
}

export function useProjectRepositories(projectId: string | undefined) {
  const sdk = useSdk();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  const project = useMemo(() => ({ id: projectId, saved: readSelection(projectId) }), [projectId]);
  const [preference, setPreference] = useState<{ project: typeof project; selection?: Selection }>();
  const selection = preference?.project === project ? preference.selection : project.saved;

  const request = useMemo(() => ({ sdk, projectId, revision }), [sdk, projectId, revision]);
  const [checkoutResult, setCheckoutResult] = useState<{
    request: typeof request;
    projectName?: string;
    error?: string;
  } & ReturnType<typeof checkoutOptions>>();
  const list = checkoutResult?.request === request ? checkoutResult : undefined;

  useEffect(() => {
    const { sdk, projectId } = request;
    if (!projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled([
      (async () => sdk.projects.get({ projectId, signal }))(),
      readyEnvironments(sdk, projectId, signal),
    ]).then(([project, environmentResult]) => {
      if (signal.aborted) return;
      const errors = [project, environmentResult].flatMap((result) =>
        result.status === "rejected" ? [errorMessage(result.reason)] : []);
      setCheckoutResult({
        request,
        projectName: project.status === "fulfilled" ? project.value.name : undefined,
        ...checkoutOptions(
          project.status === "fulfilled" ? project.value.sources : [],
          environmentResult.status === "fulfilled" ? environmentResult.value : [],
        ),
        error: errors.length > 0 ? errors.join(" · ") : undefined,
      });
    });
    return () => controller.abort();
  }, [request]);

  const checkouts = list?.options ?? [];
  const selectedCheckout = checkouts.find(({ key }) => key === selection?.checkoutKey);
  const fallbackCheckout = list?.error === undefined ? checkouts[0] : list.defaultCheckout;
  const checkout = selectedCheckout ?? (selection === undefined || list?.error === undefined ? fallbackCheckout : undefined);
  const selectedPath = selectedCheckout ? selection?.repository : undefined;
  const checkoutKey = checkout?.key;
  const environmentId = checkout?.environmentId;

  const nestedRequest = useMemo(() => ({ request, checkoutKey, environmentId }), [request, checkoutKey, environmentId]);
  const [nestedResult, setNestedResult] = useState<{
    request: typeof nestedRequest;
    data?: NestedRepositories;
    error?: string;
  }>();
  const nested = nestedResult?.request === nestedRequest ? nestedResult : undefined;

  useEffect(() => {
    const { environmentId, request: { sdk } } = nestedRequest;
    if (environmentId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const data = await sdk.environments.experimental_repos({ environmentId, signal });
        if (!signal.aborted) setNestedResult({ request: nestedRequest, data });
      } catch (cause) {
        if (!signal.aborted) setNestedResult({ request: nestedRequest, error: errorMessage(cause) });
      }
    })();
    return () => controller.abort();
  }, [nestedRequest]);

  const choices = [...new Map(nested?.data?.repos
    .filter(({ source, path }) => source !== "main" && path !== checkout?.path)
    .map((entry) => [entry.path, entry])).values()];
  const repository = choices.find(({ path }) => path === selectedPath)?.path;
  const truncated = nested?.data?.truncated ?? false;
  const missingNested = selectedPath !== undefined && repository === undefined && !truncated
    && (nested?.data !== undefined || (environmentId === undefined && list?.error === undefined));
  const waitingForSelection = selectedPath !== undefined && repository === undefined && !missingNested;

  const saveSelection = useCallback((next: Selection | undefined) => {
    if (!project.id) return;
    writeSelection(project.id, next);
    setPreference({ project, selection: next });
  }, [project]);

  useEffect(() => {
    if (!list || list.error !== undefined) return;
    if (checkoutKey !== selection?.checkoutKey || missingNested) {
      saveSelection(checkoutKey === undefined ? undefined : { checkoutKey });
    }
  }, [list, checkoutKey, selection, missingNested, saveSelection]);

  const destination = useMemo<GitDestination | undefined>(() => {
    if (!projectId || !checkout || waitingForSelection) return undefined;
    if (environmentId !== undefined) return { projectId, environmentId, ...(repository ? { repository } : {}) };
    if (checkout.sourceId !== undefined) return { projectId, sourceId: checkout.sourceId };
  }, [projectId, checkout, waitingForSelection, environmentId, repository]);
  const location = useMemo<RepositoryLocation | undefined>(() => destination && checkout && ({
    hostId: checkout.hostId, checkoutPath: checkout.path, rootPath: repository ?? checkout.path,
  }), [destination, checkout, repository]);

  const checkoutLoading = !!projectId && list === undefined;
  const repositoryLoading = environmentId !== undefined && nested === undefined;
  const nestedError = nested?.error ?? (waitingForSelection && truncated
    ? "The saved repository was not found in the truncated list." : undefined);
  const error = [list?.error, nestedError].filter(Boolean).join(" · ") || undefined;
  return {
    checkout, defaultCheckout: list?.defaultCheckout, projectName: list?.projectName,
    repository, destination, location, reload,
    checkouts, choices, truncated, error, checkoutLoading, repositoryLoading,
    loading: checkoutLoading || repositoryLoading,
    selectedPath: waitingForSelection ? selectedPath : repository,
    selectCheckout(key: string) {
      if (key !== checkoutKey && checkouts.some((entry) => entry.key === key)) saveSelection({ checkoutKey: key });
    },
    selectRepository(path: string) {
      if (checkoutKey !== undefined && (path === "" || choices.some((entry) => entry.path === path))) {
        saveSelection({ checkoutKey, repository: path || undefined });
      }
    },
  };
}

export type ProjectRepositories = ReturnType<typeof useProjectRepositories>;

export function RepositorySelectors({ repositories }: {
  repositories: ProjectRepositories;
}) {
  const {
    checkout, checkouts, choices, selectedPath, selectCheckout, selectRepository,
    checkoutLoading, repositoryLoading, error, truncated, reload,
  } = repositories;
  return <>
    {checkouts.length > 0 && <label className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className="sr-only">Checkout</span>
      <select aria-label="Checkout" className={selectClass} value={checkout?.key ?? ""} onChange={(event) => selectCheckout(event.target.value)}>
        {!checkout && <option value="" disabled>Select a checkout</option>}
        {checkouts.map(({ key, label, path, hostId }) =>
          <option key={key} value={key}>{label} · {path} ({hostId})</option>)}
      </select>
    </label>}
    {(choices.length > 0 || selectedPath !== undefined) && <label className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className="sr-only">Repository</span>
      <select aria-label="Repository" className={selectClass} value={selectedPath ?? ""} onChange={(event) => selectRepository(event.target.value)}>
        <option value="">Main repository</option>
        {selectedPath !== undefined && !choices.some(({ path }) => path === selectedPath) &&
          <option value={selectedPath} disabled>{selectedPath}</option>}
        {choices.map(({ label, path }) => <option key={path} value={path}>{label || path}</option>)}
      </select>
    </label>}
    {(checkoutLoading || repositoryLoading) && <span role="status" className="text-xs text-muted-foreground">
      {checkoutLoading ? "Loading project checkouts…" : "Loading repositories…"}
    </span>}
    {error && <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span role="alert" className="text-xs text-destructive">{error}</span>
      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={reload}>Retry</Button>
    </div>}
    {!error && <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Reload checkouts" title="Reload checkouts" onClick={reload}>
      <Icon name="RefreshCw" className="size-3.5" aria-hidden="true" />
    </Button>}
    {truncated && <span className="text-xs text-muted-foreground">BB found more repositories than can be listed here.</span>}
  </>;
}
