import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { MAX_QUERY_LENGTH, type FileSearchMatch, type FileSearchOptions, type FileSearchResult } from "../lib/file-search-contract";
import { cn } from "../lib/utils";
import { FolderPathDialog, type ReadFolders } from "./folder-path-dialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { errorMessage, segmentsRel } from "./utils";

export type FileSearchSide = "local" | "server";

type SearchSource = {
  rootName?: string;
  currentFolder: string;
  mappingFolder?: string;
  presets?: ReadonlyArray<{ label: string; path: string }>;
  readFolders?: ReadFolders;
  unavailable?: string;
};

const sourceNames = { local: "Local", server: "Server" };

function parseRelativeFolderPath(value: string): string {
  const trimmed = value.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === ".") return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    throw new Error("Enter a path relative to the root.");
  }
  return parts.join("/");
}

export function isFileSearchShortcut(event: globalThis.KeyboardEvent): boolean {
  if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.isComposing || event.code !== "KeyF") {
    return false;
  }
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest(".xterm")) return false;
  const dialog = target?.closest('[role="dialog"]');
  return !dialog || Boolean(dialog.querySelector("[data-file-content-search]"));
}

export function FileContentSearchDialog({ open, side, path, sources, onClose, onScopeChange, onSearch, onOpenMatch }: {
  open: boolean;
  side: FileSearchSide;
  path: string;
  sources: Record<FileSearchSide, SearchSource>;
  onClose: () => void;
  onScopeChange: (side: FileSearchSide, path: string) => void;
  onSearch: (side: FileSearchSide, options: FileSearchOptions, signal: AbortSignal) => Promise<FileSearchResult>;
  onOpenMatch: (side: FileSearchSide, match: FileSearchMatch) => void;
}) {
  const id = useId();
  const queryInput = useRef<HTMLTextAreaElement>(null);
  const localTab = useRef<HTMLButtonElement>(null);
  const serverTab = useRef<HTMLButtonElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [result, setResult] = useState<FileSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState(-1);
  const [pathPickerOpen, setPathPickerOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const request = useRef<AbortController>(undefined);
  const previousFocus = useRef<HTMLElement | null>(null);
  const savedPaths = useRef<Partial<Record<FileSearchSide, string>>>({});
  const wasOpen = useRef(false);
  const source = sources[side];
  const canSearch = open && !source.unavailable && query.length > 0;
  const count = result?.matches.length ?? 0;
  const resultId = `${id}-results`;
  const breadcrumbs = segmentsRel(path);
  const canBrowseFolders = Boolean(source.readFolders && !source.unavailable);

  useEffect(() => {
    if (open && !wasOpen.current) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      savedPaths.current = { [side]: path };
      setPathPickerOpen(false);
    }
    wasOpen.current = open;
  }, [open, side, path]);

  useEffect(() => {
    if (open) savedPaths.current[side] = path;
  }, [open, side, path]);

  useEffect(() => {
    const el = queryInput.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, [query, open]);

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    request.current?.abort();
  }, []);

  const run = useCallback(async () => {
    if (!canSearch) return;
    cancel();
    const controller = new AbortController();
    request.current = controller;
    setResult(null);
    setSelected(-1);
    setPending(true);
    setError(null);
    try {
      const response = await onSearch(side, { path, query, caseSensitive, regex, includeIgnored }, controller.signal);
      if (!controller.signal.aborted) {
        setResult(response);
        setSelected(-1);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause));
        setResult(null);
      }
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }, [cancel, canSearch, onSearch, side, path, query, caseSensitive, regex, includeIgnored]);

  useEffect(() => {
    setResult(null);
    setError(null);
    setSelected(-1);
    setPending(canSearch);
    if (canSearch) timer.current = setTimeout(() => void run(), 250);
    return cancel;
  }, [canSearch, run, cancel]);

  useEffect(() => {
    if (selected !== -1) activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  const openMatch = (match: FileSearchMatch) => {
    cancel();
    previousFocus.current = null;
    onOpenMatch(side, match);
  };

  const switchSide = (next: FileSearchSide) => {
    if (next === side) return;
    savedPaths.current[side] = path;
    setPathPickerOpen(false);
    onScopeChange(next, savedPaths.current[next] ?? sources[next].currentFolder);
  };

  const handleSearchKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      const match = result?.matches[selected];
      if (match) openMatch(match);
      else void run();
      return;
    }
    if (count > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const el = event.currentTarget;
      const multiline = query.includes("\n");
      const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
      if (!multiline || selected >= 0 || (event.key === "ArrowDown" && atEnd)) {
        event.preventDefault();
        setSelected((index) => event.key === "ArrowDown" ? (index + 1) % count : index <= 0 ? count - 1 : index - 1);
      }
    }
  };

  const warning = error ?? result?.warning ?? (result?.engine === "unavailable" ? "Search is unavailable for this source." : null);
  const truncationMessage = result?.truncated ? (
    result.truncatedReason === "timeout" ? "Search timed out"
      : result.truncatedReason === "max_files" ? "Stopped after reaching the file scan limit"
      : result.truncatedReason === "output_limit" ? "Search output limit reached"
      : count > 0 ? `Showing first ${count} matches…` : "Search limit reached"
  ) : null;

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => {
        if (!next) {
          setPathPickerOpen(false);
          cancel();
          onClose();
          const restore = previousFocus.current;
          previousFocus.current = null;
          if (restore?.isConnected) requestAnimationFrame(() => restore.focus());
        }
      }}>
        <DialogContent className="top-[6vh] max-h-[86dvh] max-w-3xl translate-y-0 gap-2 overflow-y-auto p-4" onOpenAutoFocus={(event) => {
          event.preventDefault();
          queryInput.current?.focus();
        }}>
          <DialogHeader data-file-content-search="" className="flex-row flex-wrap items-center gap-2 space-y-0 pr-7 text-left">
            <DialogTitle className="text-sm font-semibold">Find in files</DialogTitle>
            <DialogDescription className="sr-only">Search file contents in the selected folder.</DialogDescription>
            <div role="tablist" aria-label="Search source" className="flex items-center gap-1">
              {(["local", "server"] as const).map((tab) => (
                <Button key={tab} ref={tab === "local" ? localTab : serverTab} type="button" role="tab"
                  id={`${id}-${tab}`} aria-controls={`${id}-panel`} aria-selected={side === tab}
                  tabIndex={side === tab ? 0 : -1} variant={side === tab ? "secondary" : "ghost"} size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => switchSide(tab)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const next = tab === "local" ? "server" : "local";
                    switchSide(next);
                    (next === "local" ? localTab : serverTab).current?.focus();
                  }}>
                  {sourceNames[tab]}
                </Button>
              ))}
            </div>
          </DialogHeader>
          <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${side}`} className="grid min-w-0 gap-2">
            <div className="flex min-w-0 flex-wrap items-start gap-1">
              <textarea ref={queryInput} rows={1} aria-label="Search query" placeholder="Search text (Shift+Enter for new line)"
                value={query} maxLength={MAX_QUERY_LENGTH}
                role="combobox" aria-autocomplete="list" aria-expanded={count > 0}
                aria-controls={count > 0 ? resultId : undefined}
                aria-activedescendant={selected >= 0 ? `${resultId}-${selected}` : undefined}
                className="min-h-7 max-h-24 min-w-0 flex-1 basis-40 resize-none rounded-md border border-input bg-transparent px-2.5 py-1 text-sm leading-5 shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onChange={(event) => setQuery(event.target.value)} onKeyDown={handleSearchKey} />
              <div className="flex shrink-0 items-center gap-1">
                <Button type="button" size="icon" className="size-7" aria-label="Search" title="Search" disabled={!canSearch} onClick={() => void run()}>
                  <Icon name="Search" className="size-3.5" aria-hidden="true" />
                </Button>
                <Button type="button" size="icon" className="size-7 text-xs" variant={caseSensitive ? "secondary" : "outline"}
                  aria-label="Match case" title="Match case" aria-pressed={caseSensitive} onClick={() => setCaseSensitive(!caseSensitive)}>Aa</Button>
                <Button type="button" size="icon" className="size-7 text-xs" variant={regex ? "secondary" : "outline"}
                  aria-label="Regex" title="Regex" aria-pressed={regex} onClick={() => setRegex(!regex)}>.*</Button>
              </div>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <nav aria-label="Search path" className="flex h-6 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-input/80 bg-background/60 px-0.5 pointer-coarse:h-9">
                <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8"
                  aria-label="Choose folder" title="Choose folder" aria-haspopup="dialog"
                  disabled={!canBrowseFolders} onClick={() => setPathPickerOpen(true)}>
                  <Icon name="FolderOpen" aria-hidden="true" />
                </Button>
                <Button type="button" variant="ghost" size="sm" className="h-5 shrink-0 gap-0.5 px-1 text-xs pointer-coarse:h-8"
                  aria-label="Root" aria-current={breadcrumbs.length === 0 ? "location" : undefined}
                  title={source.rootName ?? sourceNames[side]} onClick={() => onScopeChange(side, "")}>
                  <span>Root</span>
                </Button>
                {breadcrumbs.length > 1 && (
                  <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8 sm:hidden"
                    aria-label="Go to parent folder" title={breadcrumbs.slice(0, -1).join("/")}
                    onClick={() => onScopeChange(side, breadcrumbs.slice(0, -1).join("/"))}>
                    <Icon name="ArrowUp" aria-hidden="true" />
                  </Button>
                )}
                {breadcrumbs.map((part, index) => {
                  const crumbPath = breadcrumbs.slice(0, index + 1).join("/");
                  const current = index === breadcrumbs.length - 1;
                  return (
                    <span key={crumbPath} className={cn("min-w-0 items-center", current ? "flex" : "hidden sm:flex")}>
                      <Icon name="ChevronRight" className="hidden size-3 shrink-0 text-muted-foreground sm:block" />
                      <Button type="button" variant="ghost" size="sm" className="h-5 min-w-0 gap-0.5 px-1 text-xs pointer-coarse:h-8"
                        aria-current={current ? "location" : undefined} title={crumbPath}
                        onClick={() => current ? (canBrowseFolders && setPathPickerOpen(true)) : onScopeChange(side, crumbPath)}>
                        <span className="max-w-32 truncate">{part}</span>
                      </Button>
                    </span>
                  );
                })}
              </nav>
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground" title="Include ignored & hidden">
                <Checkbox checked={includeIgnored} onCheckedChange={(checked) => setIncludeIgnored(checked === true)} />
                <span>Include ignored &amp; hidden</span>
              </label>
            </div>
            {source.unavailable && <p role="status" className="text-xs text-muted-foreground">{source.unavailable}</p>}
            {warning && <p role="alert" className="break-words rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs">{warning}</p>}
            {count > 0 && (
              <div id={resultId} role="listbox" aria-label="Search results" className="max-h-[48dvh] overflow-auto rounded-md border">
                {result?.matches.map((match, index) => (
                  <button key={index} id={`${resultId}-${index}`} ref={selected === index ? activeOption : undefined}
                    type="button" role="option" aria-selected={selected === index} tabIndex={-1}
                    onClick={() => openMatch(match)}
                    className="block w-full cursor-pointer border-b px-3 py-1.5 text-left text-xs last:border-0 hover:bg-accent aria-selected:bg-accent">
                    <span className="block break-all font-medium">{match.path}:{match.line}:{match.column}</span>
                    <span className="block whitespace-pre-wrap break-all font-mono text-muted-foreground">
                      {match.preview.slice(0, match.matchStart)}
                      <mark className="rounded-sm bg-amber-300 text-black">{match.preview.slice(match.matchStart, match.matchEnd)}</mark>
                      {match.preview.slice(match.matchEnd)}
                    </span>
                  </button>
                ))}
              </div>
            )}
            <div role="status" className="min-h-4 text-xs text-muted-foreground">
              {pending ? "Searching…" : result && result.engine !== "unavailable" ? (
                <>
                  {count} {count === 1 ? "match" : "matches"} · {result.engine}
                  {truncationMessage && <span> · {truncationMessage}</span>}
                </>
              ) : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      {canBrowseFolders && pathPickerOpen && source.readFolders && (
        <FolderPathDialog
          side={side}
          initialPath={path}
          rootName={source.rootName ?? sourceNames[side]}
          parsePath={parseRelativeFolderPath}
          readFolders={source.readFolders}
          onClose={() => setPathPickerOpen(false)}
          onChoose={(chosen) => {
            onScopeChange(side, chosen);
            setPathPickerOpen(false);
          }}
        />
      )}
    </>
  );
}
