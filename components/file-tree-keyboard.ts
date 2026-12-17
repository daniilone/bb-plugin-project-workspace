import { useRef, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { parentRel } from "./utils";

type TreeRow = { path: string };

function treeRow(tree: HTMLDivElement | null, path: string) {
  return Array.from(tree?.querySelectorAll<HTMLElement>("[data-tree-path]") ?? [])
    .find((row) => row.dataset.treePath === path);
}

export function revealTreeRow(tree: HTMLDivElement | null, path: string) {
  treeRow(tree, path)?.scrollIntoView?.({ block: "nearest" });
}

export function focusFileTree(event: MouseEvent<HTMLElement>, tree: HTMLDivElement | null) {
  const target = event.target as Element;
  if (!event.currentTarget.contains(target)) return;
  const control = target.closest("button,input,select,textarea,a,[role=menuitem]");
  if (control === null || control.hasAttribute("data-select-row")) tree?.focus({ preventScroll: true });
}

export function useFileTreeRefreshShortcut(tree: RefObject<HTMLDivElement | null>, refresh: () => void) {
  const rightControlPressed = useRef(false);
  const cancel = () => { rightControlPressed.current = false; };
  return {
    onKeyDownCapture(event: KeyboardEvent<HTMLElement>) {
      if (event.code !== "ControlRight") cancel();
      else if (!event.repeat) {
        rightControlPressed.current = event.target === tree.current && !event.altKey && !event.metaKey && !event.shiftKey;
      }
    },
    onKeyUp(event: KeyboardEvent<HTMLElement>) {
      if (event.code !== "ControlRight") return;
      const shouldRefresh = rightControlPressed.current && event.target === tree.current && !event.ctrlKey;
      cancel();
      if (shouldRefresh) refresh();
    },
    onPointerDownCapture: cancel,
    onBlur: cancel,
  };
}

export function navigateFileTree<Row extends TreeRow>(event: KeyboardEvent<HTMLDivElement>, {
  rows, currentPath, expanded, isFolder, toggleFolder, activate, select, revealParent, switchTree, search,
}: {
  rows: readonly Row[];
  currentPath: string | null;
  expanded: ReadonlySet<string>;
  isFolder: (row: Row) => boolean;
  toggleFolder: (row: Row) => void;
  activate?: (row: Row) => void;
  select: (row: Row, keys: KeyboardEvent<HTMLDivElement>) => void;
  revealParent: () => void;
  switchTree?: (backward: boolean) => boolean;
  search: { query: string; change: (query: string) => void; step: (direction: -1 | 1) => void };
}) {
  if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Tab") {
    if (switchTree?.(event.shiftKey)) event.preventDefault();
    return;
  }
  if (search.query !== "" && (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Enter")) {
    search.change("");
  }
  if (search.query !== "" && !event.shiftKey) {
    switch (event.key) {
      case "Escape":
        event.stopPropagation();
        search.change("");
        event.preventDefault();
        return;
      case "Backspace":
        search.change([...search.query].slice(0, -1).join(""));
        event.preventDefault();
        return;
      case "ArrowUp":
      case "ArrowDown":
        search.step(event.key === "ArrowDown" ? 1 : -1);
        event.preventDefault();
        return;
    }
  }
  if ([...event.key].length === 1 && (event.key !== " " || search.query !== "")) {
    search.change(search.query + event.key);
    event.preventDefault();
    return;
  }
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter"].includes(event.key) || rows.length === 0) return;
  event.preventDefault();

  const index = rows.findIndex(({ path }) => path === currentPath);
  const current = rows[index];
  const move = (row: Row | undefined) => {
    if (row === undefined) return;
    select(row, event);
    revealTreeRow(event.currentTarget, row.path);
  };
  if (current === undefined) {
    move(rows[0]);
    return;
  }

  switch (event.key) {
    case "ArrowUp":
      move(rows[index - 1]);
      break;
    case "ArrowDown":
      move(rows[index + 1]);
      break;
    case "ArrowRight":
      if (isFolder(current) && !expanded.has(current.path)) toggleFolder(current);
      else move(rows[index + 1]);
      break;
    case "ArrowLeft": {
      if (isFolder(current) && expanded.has(current.path)) toggleFolder(current);
      else {
        const parent = rows.find(({ path }) => path === parentRel(current.path));
        if (parent === undefined) revealParent();
        else move(parent);
      }
      break;
    }
    case "Enter":
      if (activate !== undefined) activate(current);
      else treeRow(event.currentTarget, current.path)?.querySelector<HTMLElement>("[data-select-row]")?.click();
      break;
  }
}
