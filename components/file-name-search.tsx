import { Fragment, useState, type RefObject } from "react";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { revealTreeRow } from "./file-tree-keyboard";

// Characters at the same index come from the same physical key.
const englishKeys = "\u0060qwertyuiop[]\\asdfghjkl;'zxcvbnm,./~!@#$%^&*()_+{}|:\"<>?";
const russianKeys = "ёйцукенгшщзхъ\\фывапролджэячсмитьбю.Ё!\"№;%:?*()_+ХЪ/ЖЭБЮ,";
const englishToRussian = new Map(Array.from(englishKeys, (key, index) => [key, russianKeys[index]]));
const russianToEnglish = new Map(Array.from(russianKeys, (key, index) => [key, englishKeys[index]]));
const layoutLetter = /[a-zа-яё]/iu;

function escapePattern(value: string) {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
}

function layoutPattern(query: string, layout: ReadonlyMap<string, string>) {
  return Array.from(query, (character) => {
    const literal = escapePattern(character);
    const converted = layout.get(character.toLowerCase());
    if (converted === undefined || converted === character) return literal;
    const alternative = escapePattern(converted);
    // Separators such as the period in an extension may already be correct.
    return layoutLetter.test(character) ? alternative : `(?:${literal}|${alternative})`;
  }).join("");
}

export function fileNamePattern(query: string) {
  if (query === "") return null;
  const patterns = new Set([escapePattern(query)]);
  if (layoutLetter.test(query)) {
    patterns.add(layoutPattern(query, englishToRussian));
    patterns.add(layoutPattern(query, russianToEnglish));
  }
  return new RegExp([...patterns].join("|"), "giu");
}

export function highlightFileName(name: string, pattern: RegExp | null) {
  if (pattern === null) return name;
  const matches = [...name.matchAll(pattern)];
  if (matches.length === 0) return name;
  let end = 0;
  const parts = matches.map((match) => {
    const start = match.index;
    const before = name.slice(end, start);
    end = start + match[0].length;
    return (
      <Fragment key={start}>
        {before}<mark className="rounded-sm bg-amber-300 text-slate-900">{match[0]}</mark>
      </Fragment>
    );
  });
  return <>{parts}{name.slice(end)}</>;
}

export function createFileNameSearch<Row extends { path: string }>({
  rows, name, query, setQuery, activePath, tree, select,
}: {
  rows: readonly Row[];
  name: (row: Row) => string;
  query: string;
  setQuery: (query: string) => void;
  activePath: RefObject<string | null>;
  tree: RefObject<HTMLDivElement | null>;
  select: (row: Row) => void;
}) {
  function findMatches(value: string) {
    const pattern = fileNamePattern(value);
    return pattern === null ? [] : rows.flatMap((row, index) =>
      name(row).search(pattern) === -1 ? [] : [{ row, index }]);
  }
  const matches = findMatches(query);
  const activeIndex = () => rows.findIndex(({ path }) => path === activePath.current);
  function goTo(row: Row | undefined) {
    if (row === undefined) return;
    select(row);
    revealTreeRow(tree.current, row.path);
  }
  return {
    query,
    count: matches.length,
    change(next: string) {
      setQuery(next);
      const nextMatches = findMatches(next);
      if (nextMatches.length === 0) return;
      const index = activeIndex();
      goTo((nextMatches.find((match) => match.index >= index) ?? nextMatches[0]).row);
    },
    step(direction: -1 | 1) {
      if (matches.length === 0) return;
      const index = activeIndex();
      if (direction === 1) {
        goTo((matches.find((match) => match.index > index) ?? matches[0]).row);
        return;
      }
      const firstAtOrAfter = matches.findIndex((match) => match.index >= index);
      goTo(matches.at(firstAtOrAfter > 0 ? firstAtOrAfter - 1 : -1)?.row);
    },
    focusTree() { tree.current?.focus({ preventScroll: true }); },
  };
}

export function FileNameSearch({ query, count, change, step, focusTree, switchTree }: ReturnType<typeof createFileNameSearch> & {
  switchTree?: (backward: boolean) => boolean;
}) {
  const [editing, setEditing] = useState(false);
  const clear = () => {
    change("");
    setEditing(false);
    focusTree();
  };

  if (!editing && query === "") {
    return (
      <button type="button" aria-label="Search by name" title="Search by name"
        className="ml-auto flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground pointer-coarse:size-9"
        onClick={() => setEditing(true)}>
        <Icon name="Search" className="size-3.5" />
      </button>
    );
  }

  return (
    <>
      <div className="relative min-w-0 flex-1" onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setEditing(false);
      }}>
        <Input autoFocus={editing} value={query} placeholder="Search…" aria-label="Search by name"
          className="h-6 px-1.5 pr-7 text-xs pointer-coarse:h-9 pointer-coarse:pr-9 pointer-coarse:text-base"
          onChange={(event) => change(event.target.value)}
          onFocus={() => setEditing(true)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.key === "Tab") {
              if (switchTree?.(event.shiftKey)) event.preventDefault();
              return;
            }
            if (event.shiftKey) return;
            if (event.key === "Escape" || event.key === "Enter" ||
                (query !== "" && (event.key === "ArrowLeft" || event.key === "ArrowRight"))) clear();
            else if (event.key === "ArrowDown" || event.key === "ArrowUp") step(event.key === "ArrowDown" ? 1 : -1);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }} />
        <button type="button" aria-label="Clear search" title="Clear search"
          className="absolute right-0.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground pointer-coarse:size-8"
          onPointerDown={(event) => event.preventDefault()}
          onClick={clear}>
          <Icon name="X" className="size-3" />
        </button>
      </div>
      {query !== "" && (
        <span className="sr-only shrink-0 text-[11px] tabular-nums text-muted-foreground @md:not-sr-only" aria-live="polite">
          {count} {count === 1 ? "match" : "matches"}
        </span>
      )}
    </>
  );
}
