// @vitest-environment jsdom
import { useState } from "react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FileContentSearchDialog, isFileSearchShortcut, type FileSearchSide } from "../components/file-content-search-dialog";
import { RemoteCodeEditor } from "../components/code-editor";
import type { FileSearchMatch, FileSearchOptions, FileSearchResult } from "../lib/file-search-contract";

installTestPluginRuntime();
afterEach(cleanup);

const match: FileSearchMatch = {
  path: "src/example.ts", line: 12, column: 7, endColumn: 13,
  preview: "const needle = 1;", matchStart: 6, matchEnd: 12,
};
const result: FileSearchResult = { matches: [match], engine: "rg", truncated: false };
const search = () => vi.fn(async (_side: FileSearchSide, _options: FileSearchOptions, _signal: AbortSignal) => result);

function renderSearch(onSearch = search(), serverConnected = false) {
  const onOpenMatch = vi.fn();
  function SearchHarness() {
    const [open, setOpen] = useState(true);
    const [scope, setScope] = useState<{ side: FileSearchSide; path: string }>({ side: "local", path: "src" });
    return (
      <FileContentSearchDialog open={open} {...scope}
        sources={{
          local: { currentFolder: "src", mappingFolder: "site" },
          server: { currentFolder: "public", unavailable: serverConnected ? undefined : "Connect an SSH server to search its files." },
        }}
        onClose={() => setOpen(false)}
        onScopeChange={(side, path) => setScope({ side, path })}
        onSearch={onSearch}
        onOpenMatch={(side, selected) => { onOpenMatch(side, selected); setOpen(false); }} />
    );
  }
  render(<SearchHarness />);
  return { onOpenMatch, onSearch, query: screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Search query" }) };
}

it("switches sources, keeps the query, and shows why Server is unavailable", () => {
  const { query, onSearch } = renderSearch();
  const dialog = screen.getByRole("dialog", { name: "Find in files" });
  expect(within(dialog).getByRole("tab", { name: "Local" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.change(query, { target: { value: "needle" } });
  const nav = within(dialog).getByRole("navigation", { name: "Search path" });
  expect(within(nav).getByRole("button", { name: "src" }).getAttribute("aria-current")).toBe("location");
  fireEvent.click(within(nav).getByRole("button", { name: "Root" }));
  expect(within(nav).getByRole("button", { name: "Root" }).getAttribute("aria-current")).toBe("location");

  fireEvent.click(screen.getByRole("tab", { name: "Server" }));
  expect(screen.getByRole("tab", { name: "Server" }).getAttribute("aria-selected")).toBe("true");
  expect(within(nav).getByRole("button", { name: "public" }).getAttribute("aria-current")).toBe("location");
  expect(query.value).toBe("needle");
  expect(screen.getByText("Connect an SSH server to search its files.")).toBeTruthy();
  fireEvent.keyDown(query, { key: "Enter" });
  expect(onSearch).not.toHaveBeenCalled();

  fireEvent.keyDown(query, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("searches on Enter, highlights the preview, and opens the keyboard-selected Server match", async () => {
  const { query, onSearch, onOpenMatch } = renderSearch(search(), true);
  fireEvent.click(screen.getByRole("tab", { name: "Server" }));
  fireEvent.change(query, { target: { value: "needle" } });
  expect(onSearch).not.toHaveBeenCalled();
  fireEvent.keyDown(query, { key: "Enter" });
  expect(onSearch).toHaveBeenCalledWith(
    "server", { query: "needle", path: "public", caseSensitive: false, regex: false, includeIgnored: false },
    expect.any(AbortSignal),
  );

  const option = await screen.findByRole("option");
  expect(option.textContent).toContain("src/example.ts:12:7");
  expect(option.querySelector("mark")?.textContent).toBe("needle");
  fireEvent.keyDown(query, { key: "ArrowDown" });
  expect(option.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(query, { key: "Enter" });
  expect(onOpenMatch).toHaveBeenCalledWith("server", match);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows warnings and the truncation reason alongside the engine", async () => {
  const onSearch = search()
    .mockResolvedValueOnce({
      engine: "unavailable", warning: "This host has no search engine.", matches: [],
      truncated: false,
    })
    .mockResolvedValueOnce({
      engine: "rg", matches: [], truncated: true, truncatedReason: "timeout",
    });
  const { query } = renderSearch(onSearch);
  fireEvent.change(query, { target: { value: "needle" } });

  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "This host has no search engine.");
  expect(screen.getByRole("status").textContent).toBe("");

  fireEvent.keyDown(query, { key: "Enter" });
  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toMatch(/0 matches · rg · Search timed out/);
  });

  onSearch.mockRejectedValueOnce(new Error("Invalid regular expression"));
  fireEvent.click(screen.getByRole("button", { name: "Regex" }));
  fireEvent.keyDown(query, { key: "Enter" });
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Invalid regular expression");
});

it("aborts pending searches and ignores stale responses when the source changes", async () => {
  let completeFirst!: (response: FileSearchResult) => void;
  const onSearch = search()
    .mockImplementationOnce(() => new Promise((resolve) => { completeFirst = resolve; }))
    .mockResolvedValueOnce({ matches: [], engine: "grep", truncated: false });
  const { query } = renderSearch(onSearch, true);
  fireEvent.change(query, { target: { value: "needle" } });
  await waitFor(() => expect(onSearch).toHaveBeenCalledTimes(1));
  const firstSignal = onSearch.mock.calls[0][2];

  fireEvent.click(screen.getByRole("tab", { name: "Server" }));
  expect(firstSignal.aborted).toBe(true);
  fireEvent.keyDown(query, { key: "Enter" });
  await screen.findByText("0 matches · grep");
  await act(async () => { completeFirst(result); });
  expect(screen.queryByRole("option")).toBeNull();
  fireEvent.keyDown(query, { key: "Escape" });
  expect(onSearch.mock.calls[1][2].aborted).toBe(true);
});

it("uses the physical KeyF with Ctrl or Cmd and leaves terminal and modal keystrokes alone", () => {
  render(
    <div>
      <button>File browser</button>
      <div className="xterm"><input aria-label="Terminal" /></div>
      <div role="dialog"><button>Other modal</button></div>
      <div role="dialog"><div data-file-content-search=""><button>Search modal</button></div></div>
    </div>,
  );
  const handled = vi.fn();
  const listener = (event: KeyboardEvent) => { if (isFileSearchShortcut(event)) handled(); };
  window.addEventListener("keydown", listener);
  try {
    const shortcut = { key: "А", code: "KeyF", shiftKey: true };
    const browser = screen.getByRole("button", { name: "File browser" });
    fireEvent.keyDown(browser, { ...shortcut, ctrlKey: true });
    fireEvent.keyDown(browser, { ...shortcut, metaKey: true });
    fireEvent.keyDown(screen.getByRole("button", { name: "Search modal" }), { ...shortcut, ctrlKey: true });
    expect(handled).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Terminal" }), { ...shortcut, ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("button", { name: "Other modal" }), { ...shortcut, ctrlKey: true });
    fireEvent.keyDown(browser, { ...shortcut, code: "KeyG", ctrlKey: true });
    fireEvent.keyDown(browser, { ...shortcut, ctrlKey: true, altKey: true });
    fireEvent.keyDown(browser, { ...shortcut, ctrlKey: true, isComposing: true });
    fireEvent.keyDown(browser, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    fireEvent.keyDown(browser, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    expect(handled).toHaveBeenCalledTimes(3);
  } finally {
    window.removeEventListener("keydown", listener);
  }
});

it("selects the requested columns once the file content loads", () => {
  const reveal = { line: 2, column: 7, endColumn: 13, token: 1 };
  const editor = (value: string) => (
    <RemoteCodeEditor path="example" value={value} ariaLabel="Edit example" theme={null} themeMode="light"
      reveal={reveal} onChange={() => {}} onSave={() => {}} />
  );
  const { container, rerender } = render(editor(""));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  expect(view.state.selection.main.empty).toBe(true);

  rerender(editor("header\nconst needle = 1;"));
  const selection = view.state.selection.main;
  expect(view.state.sliceDoc(selection.from, selection.to)).toBe("needle");
  expect(view.hasFocus).toBe(true);
});

it("opens the folder picker popup with tree selection and navigates parent breadcrumbs", async () => {
  const onSearch = search();
  const readFolders = vi.fn(async (path: string) => ({
    folders: path === "" ? ["src", "docs"] : path === "src" ? ["components"] : [],
  }));
  function Harness() {
    const [scope, setScope] = useState<{ side: FileSearchSide; path: string }>({ side: "local", path: "" });
    return (
      <FileContentSearchDialog
        open
        side={scope.side}
        path={scope.path}
        sources={{
          local: { rootName: "project (root)", currentFolder: "", readFolders },
          server: { currentFolder: "", unavailable: "Connect an SSH server." },
        }}
        onClose={() => {}}
        onScopeChange={(side, path) => setScope({ side, path })}
        onSearch={onSearch}
        onOpenMatch={() => {}}
      />
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
  const picker = await screen.findByRole("dialog", { name: "Go to local folder" });
  fireEvent.click(await within(picker).findByRole("button", { name: "Expand src" }));
  fireEvent.click(await within(picker).findByRole("button", { name: "components" }));
  fireEvent.click(within(picker).getByRole("button", { name: "Go" }));

  const nav = await screen.findByRole("navigation", { name: "Search path" });
  expect(within(nav).getByRole("button", { name: "components" })).toBeTruthy();
  fireEvent.click(within(nav).getByRole("button", { name: "src" }));
  expect(within(nav).queryByRole("button", { name: "components" })).toBeNull();
  expect(within(nav).getByRole("button", { name: "src" }).getAttribute("aria-current")).toBe("location");

  const query = screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Search query" });
  fireEvent.change(query, { target: { value: "line1\nline2" } });
  fireEvent.keyDown(query, { key: "Enter", shiftKey: true });
  expect(onSearch).not.toHaveBeenCalled();
  fireEvent.keyDown(query, { key: "Enter" });
  await waitFor(() => expect(onSearch).toHaveBeenCalledWith(
    "local",
    expect.objectContaining({ path: "src", query: "line1\nline2" }),
    expect.any(AbortSignal),
  ));
});
