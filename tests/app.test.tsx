// @vitest-environment jsdom
// Frontend behavior: the SSH connections page lists configs and connects, and the
// remote file editor loads, edits, and saves over RPC.
import { File as NodeFile } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { language, syntaxTree } from "@codemirror/language";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type * as SdkApp from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import type { FsEntry, SshFsConfig } from "../contract";
import { RemoteFileEditor } from "../components/file-editor";
import { WorkspacePage, WorkspaceSidebar } from "../components/workspace-page";
import { getDirtyDraft, resetDraftStore, setDirtyDraft } from "../components/draft-store";
import { resetSessionStore, markMountConnected } from "../components/session-store";
import { resetUploadStore } from "../components/upload-store";

// The host download path (export) is mocked: the page reports success and
// tests read the blob to verify the exported JSON.
const { saveFileMock, copyToClipboardMock } = vi.hoisted(() => ({
  saveFileMock: vi.fn(
    async (_request: { fileName: string; blob?: Blob; url?: string }) => "started" as const,
  ),
  copyToClipboardMock: vi.fn(async (_request: { text: string }) => true),
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual = await importOriginal<typeof SdkApp>();
  return {
    ...actual,
    experimental_saveFile: saveFileMock,
    experimental_copyToClipboard: copyToClipboardMock,
  };
});

// Sonner renders through a host Toaster that slot tests do not mount; spy on
// its API so connection-loss/recovery notifications are assertable.
const { toastMock } = vi.hoisted(() => ({
  toastMock: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: toastMock }));

const app = await loadPluginApp(() => import("../app"));

// Radix context menus position with floating-ui, which needs DOM geometry
// APIs jsdom lacks; no-op stubs keep the menu renderable in tests.
if (typeof globalThis.ResizeObserver === "undefined") {
  class JsdomResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver =
    JsdomResizeObserver as unknown as typeof ResizeObserver;
}
if (typeof DOMRect === "function") {
  // jsdom's DOMRect lacks the static factory Radix uses for virtual anchors.
  const domRect = DOMRect as typeof DOMRect & {
    fromRect?: (rect: DOMRectInit) => DOMRect;
  };
  const fromRect = (rect: DOMRectInit): DOMRect =>
    new DOMRect(rect.x ?? 0, rect.y ?? 0, rect.width ?? 0, rect.height ?? 0);
  if (domRect.fromRect === undefined) {
    domRect.fromRect = fromRect;
  }
}
// CodeMirror measures text with Range rects; jsdom has neither method.
if (typeof Range !== "undefined") {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [] as unknown as DOMRectList,
  });
}
if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

// The session store is module-level (it survives navigation by design);
// reset it so tests don't leak remembered dirs/connections into each other.
beforeEach(() => {
  resetSessionStore();
  resetDraftStore();
  resetUploadStore();
  copyToClipboardMock.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
  toastMock.info.mockClear();
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Handlers the tested surface never calls; renderSlot's rpc map is complete,
// so stubs keep the typed map satisfied and fail loudly if actually reached.
const neverCalled = (): never => {
  throw new Error("unexpected rpc call");
};

/** Groups start collapsed; expand them all before interacting with a mount. */
const expandAllGroups = async () => {
  // Wait for the group headers (configs loaded), then expand only the collapsed ones.
  await screen.findAllByRole("button", { name: /^(Expand|Collapse) group / });
  const buttons = screen.queryAllByRole("button", { name: /^Expand group / });
  for (const button of buttons) {
    fireEvent.click(button);
  }
};

const PROD_VIEW = {
  name: "prod",
  host: "example.com",
  user: "deploy",
  root: "/srv/app",
  connected: false,
  hasPassword: false,
};

describe("SSH connections page", () => {
  it("puts Threads before Files in the project sidebar", () => {
    const slot = renderSlot({ component: WorkspaceSidebar }, { subPath: "project/proj_main" });

    const sidebar = within(screen.getByRole("navigation", { name: "Project navigation" }));
    expect(sidebar.getAllByRole("button").map((button) => button.textContent)).toEqual(["Threads", "Files"]);
    slot.lifecycle.unmount();
  });

  it("opens project threads, edits local files, and transfers matching paths", async () => {
    const makeResponse = globalThis.Response;
    const localFile = {
      name: "local.txt",
      kind: "file",
      getFile: async () => new File([], "local.txt"),
    };
    let saved = false;
    const responseStream = new WritableStream({ close() { saved = true; } });
    const getFileHandle = vi.fn(async (_name: string, options?: FileSystemGetFileOptions) => {
      if (!options?.create) throw new DOMException("Missing", "NotFoundError");
      return { createWritable: async () => responseStream };
    });
    const pickFolder = vi.fn(async () => ({
      name: "Local project",
      getDirectoryHandle: async () => ({ name: "", kind: "directory", async *values() {} }),
      async *values(): AsyncGenerator<typeof localFile | { name: string; kind: string }> { yield localFile; },
      getFileHandle,
    }));
    const projectSettings = new Map<string, unknown>();
    const fetchTransfer = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes("/project-workspace?")) {
        const id = new URL(url, "https://bb.test").searchParams.get("project")!;
        if (options?.method === "POST") projectSettings.set(id, JSON.parse(String(options.body)));
        return makeResponse.json({ workspace: projectSettings.get(id) ?? null });
      }
      if (options?.method === "POST") return makeResponse.json({});
      return url.includes("fingerprint=true")
        ? makeResponse.json({ size: 11, digest: createHash("sha256").update("from server").digest("hex") })
        : new makeResponse("from server");
    });
    vi.stubGlobal("showDirectoryPicker", pickFolder);
    vi.stubGlobal("fetch", fetchTransfer);
    vi.stubGlobal("crypto", webcrypto);
    let newThreadCreated = false;
    const spawnThread = vi.fn(async () => {
      newThreadCreated = true;
      return { id: "thr_workspace" } as never;
    });
    const listThreads = vi.fn(async ({ projectId }: { projectId?: string }) => [
      ...(newThreadCreated && projectId === "proj_main" ? [{ id: "thr_workspace", title: "Workspace discussion", titleFallback: null }] : []),
      { id: projectId === "proj_main" ? "thr_demo" : "thr_other", title: projectId === "proj_main" ? "Project discussion" : "Other discussion", titleFallback: null },
    ] as never);
    const connectCalls: string[] = [];
    let connected = false;
    const options: NonNullable<Parameters<typeof renderSlot<{ subPath: string }, typeof rpcContract>>[2]> = {
        experimental_rpcContract: rpcContract,
        sdk: { projects: {
          list: async () => [
            { id: "proj_main", name: "Main site" },
            { id: "proj_other", name: "Other site" },
          ] as never,
        }, threads: { list: listThreads, spawn: spawnThread } },
        rpc: {
          configs_list: () => ({ configs: [
            { ...PROD_VIEW, connected },
            { ...PROD_VIEW, name: "unrelated", host: "other.example.com", group: "Other group", connected: true },
          ] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: ({ name }: { name: string }) => {
            connectCalls.push(name);
            connected = true;
            return { connected: true, root: "/srv/app", user: "deploy", host: "example.com", port: 22 };
          },
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: ({ path }) => ({
            path,
            entries: path === "docs"
              ? [
                  { name: "remote.txt", kind: "file", size: 11, mtimeMs: null, mode: null },
                  { name: "sub", kind: "dir", size: 0, mtimeMs: null, mode: null },
                  { name: "draft.txt", kind: "file", size: 0, mtimeMs: null, mode: null },
                  { name: "cache", kind: "dir", size: 0, mtimeMs: null, mode: null },
                ]
              : path === "docs/cache"
                ? [{ name: "build.log", kind: "file", size: 1, mtimeMs: null, mode: null }]
              : path === "docs/sub"
                ? [{ name: "server-only.txt", kind: "file", size: 1, mtimeMs: null, mode: null }]
                : path === "other"
                  ? [{ name: "other-only.txt", kind: "file", size: 1, mtimeMs: null, mode: null }]
                  : [
                    { name: "a-before-folders.txt", kind: "file", size: 1, mtimeMs: null, mode: null },
                    { name: "docs", kind: "dir", size: 0, mtimeMs: null, mode: null },
                    { name: "other", kind: "dir", size: 0, mtimeMs: null, mode: null },
                  ],
            truncated: false,
          }),
          fs_read: ({ path }) => ({ path, content: "from server", size: 11, mtimeMs: null, isBinary: false }),
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
    };
    const legacy = renderSlot(app.navPanels[0]!, { subPath: "" }, options);

    await expandAllGroups();
    await legacy.findByText("prod");

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(connectCalls).toEqual(["prod"]));
    fireEvent.click(await screen.findByTitle("Open docs"));
    fireEvent.click(await screen.findByRole("button", { name: "Choose folder" }));
    expect(pickFolder).toHaveBeenCalledWith({ mode: "readwrite", id: "project-workspace-local" });

    fireEvent.click(await screen.findByRole("checkbox", { name: "local.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Upload to server" }));
    await waitFor(() => expect(fetchTransfer).toHaveBeenCalledWith(
      expect.stringContaining("/upload?mount=prod&path=docs%2Flocal.txt&offset=0&createOnly=true"),
      expect.objectContaining({ method: "POST" }),
    ));

    fireEvent.click(await screen.findByRole("checkbox", { name: "Select remote.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy to local folder" }));
    await waitFor(() => expect(saved).toBe(true));
    expect(getFileHandle).toHaveBeenLastCalledWith("remote.txt", { create: true });
    expect(fetchTransfer).toHaveBeenCalledWith(expect.stringContaining("/download?mount=prod&path=docs%2Fremote.txt"));
    legacy.lifecycle.unmount();
    projectSettings.set("proj_main", { mount: "prod", activeMapping: "", mappings: [] });
    let slot = renderSlot(app.navPanels[1]!, { subPath: "" }, options);
    fireEvent.click(await screen.findByRole("button", { name: "Main site" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main/threads" } });
    expect(screen.getByRole("button", { name: "Other site" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Local files" })).toBeNull();
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main/threads" />);
    expect(await screen.findByRole("button", { name: "Project discussion" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByRole("heading", { name: "Main site" })).toBeTruthy();
    expect(screen.queryByText("Other site")).toBeNull();
    expect(screen.queryByText("other.example.com")).toBeNull();
    expect(screen.queryByRole("button", { name: "Export configs" })).toBeNull();
    expect(screen.queryByText("local.txt")).toBeNull();
    const serverRoot = within(screen.getByRole("region", { name: "Server files" }));
    await serverRoot.findByTitle("Open docs");
    expect(serverRoot.getAllByRole("listitem").slice(1).map((item) => item.textContent)).toEqual([
      expect.stringContaining("docs"),
      expect.stringContaining("other"),
      expect.stringContaining("a-before-folders.txt"),
    ]);
    expect(serverRoot.getByTitle("Open other").closest("li")?.classList.contains("bg-orange-500/5")).toBe(true);
    fireEvent.click(serverRoot.getByTitle("Open docs"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Add mapping" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Add mapping" }));
    expect(screen.queryByRole("option", { name: "unrelated" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Mapping name"), { target: { value: "Website" } });
    expect((screen.getByLabelText("Server folder") as HTMLInputElement).value).toBe("docs");
    fireEvent.change(screen.getByLabelText("Local folder"), { target: { value: "../outside" } });
    fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot leave the working folder/);
    fireEvent.change(screen.getByLabelText("Local folder"), { target: { value: "./src/site/" } });
    fireEvent.change(screen.getByLabelText("Exclude from comparison"), { target: { value: "draft.txt\ncache/build.log" } });
    fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(await screen.findByRole("option", { name: "Website" })).toBeTruthy();
    expect(projectSettings.get("proj_main")).toMatchObject({
      mappings: [{ name: "Website", remoteRoot: "docs", localRoot: "src/site", comparisonExcludes: ["draft.txt", "cache/build.log"] }],
    });

    let localText = "from local!";
    const mappedFile = {
      name: "remote.txt",
      kind: "file",
      getFile: async () => new NodeFile([localText], "remote.txt") as unknown as File,
      createWritable: async () => {
        const chunks: Uint8Array[] = [];
        const stream = new WritableStream<Uint8Array>({
          write(chunk) { chunks.push(chunk); },
          close() { localText = Buffer.concat(chunks).toString(); },
        });
        return Object.assign(stream, {
          write: async (chunk: Uint8Array) => {
            const writer = stream.getWriter();
            try { await writer.write(chunk); } finally { writer.releaseLock(); }
          },
          close: async () => {
            const writer = stream.getWriter();
            try { await writer.close(); } finally { writer.releaseLock(); }
          },
        });
      },
    };
    const sub = {
      name: "sub",
      kind: "directory",
      async *values() {},
    };
    const site = {
      name: "site",
      kind: "directory",
      getDirectoryHandle: vi.fn(async () => sub),
      async *values() {
        yield sub;
        yield mappedFile;
        yield { ...localFile, name: "draft.txt" };
        yield { ...sub, name: "cache" };
      },
      getFileHandle: vi.fn(async () => mappedFile),
    };
    const source = {
      name: "src",
      kind: "directory",
      getDirectoryHandle: vi.fn(async () => site),
      async *values() { yield site; },
    };
    const getWorkspaceFolder = vi.fn(async (name: string) => {
      if (name !== "src") throw new DOMException("Missing", "NotFoundError");
      return source;
    });
    pickFolder.mockResolvedValueOnce({
      name: "Mapped local project",
      getDirectoryHandle: getWorkspaceFolder as never,
      async *values() { yield source; yield { ...localFile, name: "outside-mapping.txt" }; },
      getFileHandle: getFileHandle,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Choose working folder" }));
    const local = within(screen.getByRole("region", { name: "Local files" }));
    const server = within(screen.getByRole("region", { name: "Server files" }));
    expect(await local.findByRole("button", { name: "outside-mapping.txt" })).toBeTruthy();
    const unmappedLocalRow = local.getByRole("button", { name: "outside-mapping.txt" }).closest("li")!;
    expect(unmappedLocalRow.hasAttribute("data-mapped")).toBe(false);
    expect(unmappedLocalRow.classList.contains("bg-orange-500/5")).toBe(true);
    fireEvent.click(local.getByRole("button", { name: "Expand src" }));
    fireEvent.click(await local.findByRole("button", { name: "Expand site" }));
    const localFileRow = (await local.findByRole("button", { name: "remote.txt" })).closest("li")!;
    expect(localFileRow.getAttribute("data-mapped")).toBe("true");
    expect(localFileRow.classList.contains("bg-orange-500/5")).toBe(false);
    expect(await within(localFileRow).findByRole("img", { name: "Unverified" })).toBeTruthy();
    expect(fetchTransfer.mock.calls.some(([url]) => url.includes("fingerprint=true"))).toBe(false);
    fireEvent(window, new Event("focus"));
    expect(fetchTransfer.mock.calls.some(([url]) => url.includes("fingerprint=true"))).toBe(false);
    fireEvent.click(within(localFileRow).getByRole("button", { name: "Check status for remote.txt" }));
    expect((await within(localFileRow).findByRole("img", { name: "Different" })).classList.contains("bg-amber-400")).toBe(true);
    expect(fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true"))).toHaveLength(1);
    const serverFileRow = server.getByTitle("Compare remote.txt").closest("li")!;
    expect(await within(serverFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    expect(serverFileRow.getAttribute("data-mapped")).toBe("true");
    expect(serverFileRow.classList.contains("bg-orange-500/5")).toBe(false);
    const excludedLocal = local.getByRole("button", { name: "draft.txt" }).closest("li")!;
    const excludedServer = server.getByTitle("Compare draft.txt").closest("li")!;
    for (const row of [excludedLocal, excludedServer]) {
      await waitFor(() => expect(row.classList.contains("bg-violet-500/10")).toBe(true));
      expect(within(row).queryByRole("img")).toBeNull();
    }
    const cacheRow = server.getByTitle("Open cache").closest("li")!;
    expect(await within(cacheRow).findByRole("img", { name: "Unverified" })).toBeTruthy();
    fireEvent.click(within(cacheRow).getByRole("button", { name: "Check status for cache" }));
    expect(await within(cacheRow).findByRole("img", { name: "Identical" })).toBeTruthy();
    fireEvent.click(server.getByRole("button", { name: "Expand cache" }));
    const excludedChild = (await server.findByTitle("Compare build.log")).closest("li")!;
    await waitFor(() => expect(excludedChild.classList.contains("bg-violet-500/10")).toBe(true));

    fireEvent.contextMenu(local.getByRole("button", { name: "draft.txt" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(false));

    const mappedFolder = local.getByRole("button", { name: "site" });
    fireEvent.contextMenu(mappedFolder);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Exclude from comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(true));
    expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(true);

    fireEvent.contextMenu(local.getByRole("button", { name: "draft.txt" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(false));
    expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(true);
    expect(projectSettings.get("proj_main")).toMatchObject({
      mappings: [{ comparisonExcludes: ["cache/build.log", ""], comparisonIncludes: ["draft.txt"] }],
    });

    fireEvent.contextMenu(mappedFolder);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(false));
    fireEvent.click(mappedFolder);
    await local.findByRole("button", { name: "remote.txt" });
    expect(fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true"))).toHaveLength(1);
    expect(await within(serverFileRow).findByRole("img", { name: "Unverified" })).toBeTruthy();
    expect(local.getByRole("button", { name: "Mapped local project" })).toBeTruthy();
    expect(local.queryByText("outside-mapping.txt")).toBeNull();
    expect(getWorkspaceFolder).toHaveBeenCalledWith("src", { create: false });
    expect(source.getDirectoryHandle).toHaveBeenCalledWith("site", { create: false });
    fireEvent.click(local.getByRole("button", { name: "remote.txt" }));
    const diff = await screen.findByTestId("bb-diff");
    await waitFor(() => expect(fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true"))).toHaveLength(2));
    expect(diff.getAttribute("data-view")).toBe("split");
    expect(diff.textContent).toContain("-from server");
    expect(diff.textContent).toContain("+from local!");
    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    expect((await screen.findByTestId("bb-source-code")).textContent).toContain("from local!");
    fireEvent.click(screen.getByRole("button", { name: "Edit local file" }));
    const localEditor = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
    act(() => localEditor.dispatch({ changes: { from: 0, to: localEditor.state.doc.length, insert: "edited locally" } }));
    fireEvent.click(screen.getByRole("button", { name: "Save local file" }));
    await waitFor(() => expect(localText).toBe("edited locally"));

    const toolbar = within(screen.getByRole("dialog", { name: "src/site/remote.txt" }));
    fireEvent.click(toolbar.getByRole("button", { name: "Upload to server" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace file" }));
    await waitFor(() => expect(fetchTransfer).toHaveBeenCalledWith(
      expect.stringMatching(/\/upload\?mount=prod&path=docs%2Fremote\.txt&offset=0&staging=.*&final=true/),
      expect.objectContaining({ method: "POST" }),
    ));
    await waitFor(() => expect(toolbar.getByRole("button", { name: "Download to project" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(toolbar.getByRole("button", { name: "Download to project" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace file" }));
    await waitFor(() => expect(localText).toBe("from server"));
    expect(site.getFileHandle).toHaveBeenCalledWith("remote.txt", { create: false });

    fireEvent.click(screen.getByRole("button", { name: "Server" }));
    expect((await screen.findByTestId("bb-source-code")).textContent).toContain("from server");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const synced = (await local.findByRole("button", { name: "remote.txt" })).closest("li")!;
    expect((await within(synced).findByRole("img", { name: "Identical" })).classList.contains("bg-emerald-500")).toBe(true);
    const checksBeforeServerOpen = fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true")).length;
    fireEvent.click(server.getByTitle("Compare remote.txt"));
    expect(await screen.findByRole("dialog", { name: "src/site/remote.txt" })).toBeTruthy();
    await waitFor(() => expect(fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true"))).toHaveLength(checksBeforeServerOpen + 1));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(local.getByRole("button", { name: "sub" }));
    expect(await local.findByText("Empty folder")).toBeTruthy();
    expect(server.getByTitle("Compare remote.txt")).toBeTruthy();
    expect(server.queryByTitle("Compare server-only.txt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await screen.findByRole("button", { name: "Check all" });
    fireEvent.click(server.getByRole("button", { name: "Expand sub" }));
    const missingFile = (await server.findByTitle("Compare server-only.txt")).closest("li")!;
    expect((await within(missingFile).findByRole("img", { name: "Server only" })).classList.contains("bg-red-500")).toBe(true);
    fireEvent.click(server.getByTitle("Open sub"));
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    fireEvent.click(await screen.findByRole("button", { name: "Project discussion" }));
    expect(screen.queryByRole("button", { name: "SSH connection" })).toBeNull();
    expect((await screen.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("thr_demo");
    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_main" }));

    // Opening the workspace from the navigation rail sends an empty subPath
    // after the previous workspace has unmounted.
    slot.lifecycle.unmount();
    slot = renderSlot(app.navPanels[1]!, { subPath: "" }, options);
    expect(await screen.findByRole("heading", { name: "Main site" })).toBeTruthy();
    expect((await screen.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("thr_demo");
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main/threads", replace: true },
    });
    const navigationBeforeCompose = slot.navigateCalls.length;
    const threadPanel = within(screen.getByRole("region", { name: "Project threads" }));
    fireEvent.click(threadPanel.getByRole("button", { name: "New thread" }));
    expect(threadPanel.getByTestId("bb-new-thread-composer").getAttribute("data-default-project-id")).toBe("proj_main");
    expect(slot.navigateCalls).toHaveLength(navigationBeforeCompose);
    fireEvent.click(threadPanel.getByRole("button", { name: "Cancel" }));
    expect(threadPanel.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe("thr_demo");
    fireEvent.click(threadPanel.getByRole("button", { name: "New thread" }));
    fireEvent.change(threadPanel.getByTestId("bb-new-thread-composer-input"), { target: { value: "Inspect the project" } });
    fireEvent.click(threadPanel.getByRole("button", { name: "Start thread" }));
    expect(spawnThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: "proj_main",
      input: [{ type: "text", text: "Inspect the project", mentions: [] }],
    }));
    const newThreadPath = "project/proj_main/thread/thr_workspace";
    await waitFor(() => expect(slot.navigateCalls.slice(navigationBeforeCompose)).toEqual([
      { method: "toPluginPanel", path: "workspace", options: { subPath: newThreadPath } },
    ]));
    slot.lifecycle.rerender(<WorkspacePage subPath={newThreadPath} />);
    expect(screen.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe("thr_workspace");
    expect((await screen.findByRole("button", { name: "Workspace discussion" })).getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByTitle("Compare server-only.txt")).toBeTruthy();
    const sshConnection = screen.getByRole("button", { name: "SSH connection" });
    expect(sshConnection.parentElement?.contains(screen.getByRole("button", { name: "Add mapping" }))).toBe(true);

    expect(screen.queryByRole("button", { name: "Back to projects" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "projects" } });
    slot.lifecycle.rerender(<WorkspacePage subPath="projects" />);
    const picker = within(screen.getByRole("list", { name: "Projects" }));
    expect(screen.getByRole("navigation", { name: "Open projects" })).toBeTruthy();
    fireEvent.click(picker.getByRole("button", { name: "Other site" }));
    const otherThreadsPath = "project/proj_other/threads";
    expect(slot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath } });
    expect(screen.queryByTestId("bb-thread-chat")).toBeNull();

    projectSettings.set("proj_other", {
      mount: "prod",
      activeMapping: "other-mapping",
      mappings: [{ id: "other-mapping", name: "Other folder", remoteRoot: "other" }],
    });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_other" />);
    expect(await screen.findByRole("heading", { name: "Other site" })).toBeTruthy();
    fireEvent.click(await screen.findByTitle("Open other"));
    expect(await screen.findByText("other-only.txt")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Main site" })).toBeNull();
    expect(screen.queryByText("Project discussion")).toBeNull();
    expect(screen.queryByRole("option", { name: "Website" })).toBeNull();
    expect(screen.queryByText("remote.txt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    expect(screen.queryByText("Project discussion")).toBeNull();
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    let openProjects = within(screen.getByRole("navigation", { name: "Open projects" }));
    expect(within(openProjects.getByRole("list")).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Main site", "Other site", "Open project",
    ]);
    expect(openProjects.getByRole("button", { name: "Other site" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(openProjects.getByRole("button", { name: "Main site" }));
    expect(slot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main" } });
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByRole("option", { name: "Website" })).toBeTruthy();
    fireEvent.click(openProjects.getByRole("button", { name: "Other site" }));
    expect(slot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath } });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    slot.lifecycle.unmount();

    slot = renderSlot(app.navPanels[1]!, { subPath: "" }, options);
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    openProjects = within(screen.getByRole("navigation", { name: "Open projects" }));
    expect(await openProjects.findByRole("button", { name: "Main site" })).toBeTruthy();
    expect(openProjects.getByRole("button", { name: "Other site" }).getAttribute("aria-current")).toBe("page");
    const navigationBeforeClose = slot.navigateCalls.length;
    fireEvent.click(openProjects.getByRole("button", { name: "Close Main site" }));
    expect(openProjects.queryByRole("button", { name: "Main site" })).toBeNull();
    expect(slot.navigateCalls).toHaveLength(navigationBeforeClose);

    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    fireEvent.click(openProjects.getByRole("button", { name: "Close Main site" }));
    expect(slot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath, replace: true } });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    fireEvent.click(openProjects.getByRole("button", { name: "Close Other site" }));
    expect(slot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "projects", replace: true } });
    slot.lifecycle.rerender(<WorkspacePage subPath="projects" />);
    expect(screen.queryByRole("navigation", { name: "Open projects" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("lists connections under their group headers, collapses by default, and remembers the state", async () => {
    const stubs = {
      configs_list: () => ({
        configs: [
          { ...PROD_VIEW, name: "ssh1", group: "SIT" },
          { ...PROD_VIEW, name: "ssh2", group: "SIT" },
          { ...PROD_VIEW, name: "ssh3", group: "DEV", host: "dev.example.com" },
          // Saved before grouping existed: shown in the fallback group.
          { ...PROD_VIEW, name: "ssh5", host: "legacy.example.com" },
        ],
      }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: neverCalled,
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );

    await slot.findByText("SIT");
    await slot.findByText("DEV");
    await slot.findByText("Default");
    // Every group starts collapsed.
    expect(screen.queryByText("ssh1")).toBeNull();
    expect(screen.queryByText("ssh3")).toBeNull();
    expect(screen.queryByText("ssh5")).toBeNull();

    // Expanding one group reveals only that group's connections.
    fireEvent.click(screen.getByRole("button", { name: "Expand group SIT" }));
    await slot.findByText("ssh1");
    await slot.findByText("ssh2");
    expect(screen.queryByText("ssh3")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand group DEV" }));
    await slot.findByText("ssh3");
    slot.lifecycle.unmount();

    // The collapse/expand state survives leaving the page and coming back.
    const second = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await second.findByText("SIT");
    expect(screen.queryByText("ssh1")).toBeTruthy(); // SIT stayed expanded
    expect(screen.getByText("ssh3")).toBeTruthy(); // DEV stayed expanded
    expect(screen.queryByText("ssh5")).toBeNull(); // Default stays collapsed

    fireEvent.click(screen.getByRole("button", { name: "Collapse group SIT" }));
    await waitFor(() => expect(screen.queryByText("ssh1")).toBeNull());
    second.lifecycle.unmount();

    const third = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await third.findByText("SIT");
    expect(screen.queryByText("ssh1")).toBeNull(); // collapse persisted too
    expect(screen.getByText("ssh3")).toBeTruthy();
    third.lifecycle.unmount();
  });

  it("switches between connected servers with tabs", async () => {
    const listedMounts: string[] = [];
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({
            configs: [
              { ...PROD_VIEW, connected: true },
              { ...PROD_VIEW, name: "stage", host: "stage.example.com", connected: true },
            ],
          }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: ({ mount }: { mount: string }) => {
            listedMounts.push(mount);
            return { path: ".", entries: [], truncated: false };
          },
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );

    // Auto-selects the first connected mount and lists its root.
    await waitFor(() => expect(listedMounts).toEqual(["prod"]));

    // The second server's tab switches the browser to it.
    fireEvent.click(screen.getByRole("tab", { name: /stage/ }));
    await waitFor(() => expect(listedMounts).toEqual(["prod", "stage"]));
    slot.lifecycle.unmount();
  });

  it("restores the last directory when the page remounts", async () => {
    const listedPaths: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => {
        listedPaths.push(path);
        return {
          path,
          entries: (
            path === "."
              ? [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
              : [{ name: "main.ts", kind: "file", size: 5, mtimeMs: 1, mode: 0o100644 }]
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const first = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await first.findByText("apps");
    fireEvent.click(screen.getByRole("button", { name: "apps" })); // the row, not "Expand apps"
    await first.findByText("main.ts");
    first.lifecycle.unmount(); // "navigate away"

    // A fresh page mount restores the directory, not the root.
    const second = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await second.findByText("main.ts");
    expect(listedPaths).toContain("apps");
    second.lifecycle.unmount();
  });

  it("navigates to a manually typed path, normalizing it against the mount root", async () => {
    const listedPaths: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => {
        listedPaths.push(path);
        return {
          path,
          entries: (
            path === "apps/src"
              ? [{ name: "main.ts", kind: "file", size: 5, mtimeMs: 1, mode: 0o100644 }]
              : [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await slot.findByText("apps");

    // A full remote path loses the mount root; duplicate, "." and trailing
    // slashes collapse to the root-relative path the server expects.
    fireEvent.click(screen.getByRole("button", { name: "Edit path" }));
    const input = (await screen.findByRole("textbox", { name: "Go to path" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "/srv/app/apps//src/./" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await slot.findByText("main.ts");
    expect(listedPaths).toContain("apps/src");
    // Committing returns the bar to breadcrumbs.
    expect(screen.queryByRole("textbox", { name: "Go to path" })).toBeNull();

    // A traversal attempt is refused in the UI, before any RPC call.
    const callsBefore = listedPaths.length;
    fireEvent.click(screen.getByRole("button", { name: "Edit path" }));
    const invalid = screen.getByRole("textbox", { name: "Go to path" });
    fireEvent.change(invalid, { target: { value: "../etc" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await slot.findByText("Path escapes the mount root");
    expect(listedPaths).toHaveLength(callsBefore);

    // Escape cancels editing without navigating.
    fireEvent.keyDown(invalid, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Go to path" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("expands folders in place with the chevron; the row click still navigates", async () => {
    const listedPaths: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => {
        listedPaths.push(path);
        return {
          path,
          entries: (
            path === "."
              ? [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
              : path === "apps"
                ? [
                    { name: "src", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
                    { name: "readme.md", kind: "file", size: 3, mtimeMs: 1, mode: 0o100644 },
                  ]
                : []
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await slot.findByText("apps");

    // The chevron expands in place: children appear without changing the path.
    fireEvent.click(screen.getByRole("button", { name: "Expand apps" }));
    await slot.findByText("readme.md");
    expect(listedPaths).toEqual([".", "apps"]);

    // Collapse hides them again.
    fireEvent.click(screen.getByRole("button", { name: "Collapse apps" }));
    await waitFor(() => expect(screen.queryByText("readme.md")).toBeNull());

    // Clicking a folder row navigates into it — including from a subdirectory
    // (paths must stay root-relative, not the plain entry name).
    fireEvent.click(screen.getByRole("button", { name: "apps" }));
    await slot.findByText("readme.md");
    fireEvent.click(screen.getByRole("button", { name: "src" }));
    await slot.findByText("Empty directory");
    expect(listedPaths).toContain("apps/src");
    slot.lifecycle.unmount();
  });

  it("doesn't descend into a doubled path when a folder is clicked twice while loading", async () => {
    const listedPaths: string[] = [];
    const appsGate = Promise.withResolvers<void>();
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: async ({ path }: { path: string }) => {
        listedPaths.push(path);
        if (path === "apps") await appsGate;
        return {
          path,
          entries: (
            path === "."
              ? [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
              : [{ name: "main.ts", kind: "file", size: 5, mtimeMs: 1, mode: 0o100644 }]
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await slot.findByText("apps");

    // Fast double-click on the same row while "apps" is still loading: after
    // the first click the row is gone, so the second click must not resolve
    // the old root entry name against the new path ("apps/apps").
    const row = screen.getByRole("button", { name: "apps" });
    fireEvent.click(row);
    fireEvent.click(row);
    await slot.findByText(/Loading apps/);

    appsGate.resolve();
    await slot.findByText("main.ts");
    expect(listedPaths).toEqual([".", "apps"]);
    slot.lifecycle.unmount();
  });

  it("ignores a slow listing that resolves after the user navigated away", async () => {
    const listedPaths: string[] = [];
    const appsGate = Promise.withResolvers<void>();
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: async ({ path }: { path: string }) => {
        listedPaths.push(path);
        if (path === "apps") await appsGate.promise;
        return {
          path,
          entries: (
            path === "."
              ? [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
              : [{ name: "main.ts", kind: "file", size: 5, mtimeMs: 1, mode: 0o100644 }]
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await slot.findByText("apps");

    // Enter "apps" (slow), then go back to the cached root before it resolves.
    fireEvent.click(screen.getByRole("button", { name: "apps" }));
    fireEvent.click(screen.getByRole("button", { name: "Mount root" }));
    appsGate.resolve();

    await waitFor(() => {
      expect(listedPaths).toEqual([".", "apps"]);
      expect(screen.getByRole("button", { name: "apps" })).toBeTruthy();
      expect(screen.queryByText("main.ts")).toBeNull();
    });
    slot.lifecycle.unmount();
  });

  it("asks what to do with an unsaved draft when reopening the same file", async () => {
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [{ name: "a.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 }] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    // Keep draft: the file opens and the draft stays for the editor to restore.
    setDirtyDraft({ mount: "prod", path: "a.txt", content: "edited" });
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("a.txt");
    fireEvent.click(screen.getByRole("button", { name: "a.txt" }));
    await slot.findByText(/unsaved draft/);
    fireEvent.click(screen.getByRole("button", { name: "Keep draft" }));
    await waitFor(() => expect(slot.inspection.experimental_panelCalls).toHaveLength(1));
    expect(getDirtyDraft("prod", "a.txt")?.content).toBe("edited");
    slot.lifecycle.unmount();

    // Discard: the draft is cleared and the file opens fresh.
    setDirtyDraft({ mount: "prod", path: "a.txt", content: "edited" });
    const second = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await second.findByText("a.txt");
    fireEvent.click(screen.getByRole("button", { name: "a.txt" }));
    await second.findByText(/unsaved draft/);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(getDirtyDraft("prod", "a.txt")).toBeUndefined());
    second.lifecycle.unmount();
  });

  it("sorts the listing by name and last modified", async () => {
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "b.txt", kind: "file", size: 1, mtimeMs: 3, mode: 0o100644 },
          { name: "a.txt", kind: "file", size: 2, mtimeMs: 1, mode: 0o100644 },
          { name: "c.txt", kind: "file", size: 3, mtimeMs: 2, mode: 0o100644 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };
    const names = () =>
      screen.getAllByRole("button", { name: /\.txt$/ }).map((button) => button.textContent);

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await slot.findByText("a.txt");
    expect(names()).toEqual(["a.txt", "b.txt", "c.txt"]); // default: name asc

    fireEvent.click(screen.getByRole("button", { name: "Sort by name" }));
    await waitFor(() => expect(names()).toEqual(["c.txt", "b.txt", "a.txt"]));

    // Last modified defaults to newest-first, toggles to oldest-first.
    fireEvent.click(screen.getByRole("button", { name: "Sort by last modified" }));
    await waitFor(() => expect(names()).toEqual(["b.txt", "c.txt", "a.txt"]));
    fireEvent.click(screen.getByRole("button", { name: "Sort by last modified" }));
    await waitFor(() => expect(names()).toEqual(["a.txt", "c.txt", "b.txt"]));
    slot.lifecycle.unmount();
  });

  it("auto-reconnects a mount whose session is still fresh", async () => {
    const connectCalls: string[] = [];
    let connected = false;
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: ({ name }: { name: string }) => {
        connectCalls.push(name);
        connected = true;
        return { connected: true, root: "/srv/app", user: "deploy", host: "example.com", port: 22 };
      },
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({ path: ".", entries: [], truncated: false }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    // Session: user connects, then the page is left (unmount).
    const first = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await expandAllGroups();
    await first.findByText("prod");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(connectCalls).toEqual(["prod"]));
    first.lifecycle.unmount();

    // While away the server idle-closed the connection (connected=false).
    // Returning restores the session automatically — no manual connect.
    connected = false;
    const second = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await waitFor(() => expect(connectCalls).toEqual(["prod", "prod"]));
    second.lifecycle.unmount();
  });

  it("manual disconnect ends the session: no auto-reconnect on return", async () => {
    const connectCalls: string[] = [];
    let connected = false;
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: ({ name }: { name: string }) => {
        connectCalls.push(name);
        connected = true;
        return { connected: true, root: "/srv/app", user: "deploy", host: "example.com", port: 22 };
      },
      mounts_disconnect: () => {
        connected = false;
        return { disconnected: true };
      },
      mounts_test: neverCalled,
      fs_list: () => ({ path: ".", entries: [], truncated: false }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const first = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await expandAllGroups();
    await first.findByText("prod");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(connectCalls).toEqual(["prod"]));
    await first.findByRole("button", { name: "Disconnect" });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    // After the manual disconnect the browser area shows the neutral hint,
    // not a connect prompt.
    await first.findByText(/is not connected\. Connect it from the mounts list/);
    first.lifecycle.unmount();

    // Returning reconnects nothing: the session ended when the user
    // disconnected manually, despite the fresh remember window.
    connected = false;
    const second = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await second.findByText(/Pick a mount on the left/);
    const { promise: settle, resolve: done } = Promise.withResolvers<void>();
    setTimeout(done, 50);
    await settle;
    expect(connectCalls).toEqual(["prod"]);
    second.lifecycle.unmount();
  });

  it("forgets the remembered directory once the session window elapsed", async () => {
    const listedPaths: string[] = [];
    let connected = false;
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: () => {
        connected = true;
        return { connected: true, root: "/srv/app", user: "deploy", host: "example.com", port: 22 };
      },
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => {
        listedPaths.push(path);
        return {
          path,
          entries: (
            path === "."
              ? [{ name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }]
              : []
          ) as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    let clock = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);

    const first = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await expandAllGroups();
    await first.findByText("prod");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await first.findByText("apps");
    fireEvent.click(screen.getByRole("button", { name: "apps" }));
    await waitFor(() => expect(listedPaths).toContain("apps"));
    first.lifecycle.unmount();

    // Away longer than `sessionRememberSeconds`: idle-closed and expired.
    connected = false;
    clock += 601_000;
    listedPaths.length = 0;

    const second = renderSlot<{ subPath: string }, typeof rpcContract>(app.navPanels[0]!, { subPath: "" }, {
      experimental_rpcContract: rpcContract,
      rpc: stubs,
    });
    await second.findByText(/Pick a mount on the left/);
    await expandAllGroups();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await second.findByText("apps");
    // Reconnecting lands on the mount root, not the stale directory.
    expect(listedPaths).toEqual(["."]);
    second.lifecycle.unmount();
  });

  it("shows a hint when no configs exist", async () => {
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: neverCalled,
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );
    await slot.findByText(/No SSH connection configs yet/);
    slot.lifecycle.unmount();
  });

  it("tests unsaved form values from the config dialog", async () => {
    let tested: { name: string; config?: SshFsConfig; password?: string | null } | null = null;
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: (input: {
            name: string;
            config?: SshFsConfig;
            password?: string | null;
          }) => {
            tested = input;
            return { ok: true, latencyMs: 42 };
          },
          fs_list: neverCalled,
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );
    await slot.findByText(/No SSH connection configs yet/);
    fireEvent.click(screen.getAllByRole("button", { name: "Add config" })[0]!);

    fireEvent.change(await screen.findByLabelText("Host"), {
      target: { value: "example.com" },
    });
    fireEvent.change(screen.getByLabelText("User"), { target: { value: "deploy" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "stage" } });
    fireEvent.change(screen.getByLabelText("Root (mounted directory)"), {
      target: { value: "/srv/stage" },
    });
    expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe("example.com");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("stage");
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(tested).not.toBeNull());
    await screen.findByText("Connection OK (42 ms)");
    expect(tested).toMatchObject({
      name: "stage",
      config: {
        name: "stage",
        host: "example.com",
        user: "deploy",
        root: "/srv/stage",
      },
    });
    slot.lifecycle.unmount();
  });

  it("exports configs as a JSON file without secrets or view fields", async () => {
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, hasPassword: true }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: async () =>
            JSON.stringify({ version: 1, configs: [{ name: "prod", host: "example.com", user: "deploy", root: "/srv/app" }] }),
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: neverCalled,
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );
    await slot.findByText("Default");

    fireEvent.click(screen.getByRole("button", { name: "Export configs" }));
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));
    const request = saveFileMock.mock.calls[0]![0];
    expect(request.fileName).toBe("project-workspace-connections.json");
    // jsdom's Blob has no .text(); read through FileReader instead.
    const blobText = (blob: Blob) => {
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
      return promise;
    };
    const exported = JSON.parse(await blobText(request.blob!));
    expect(exported).toEqual({
      version: 1,
      configs: [{ name: "prod", host: "example.com", user: "deploy", root: "/srv/app" }],
    });
    slot.lifecycle.unmount();
  });

  it("export file carries saved passwords", async () => {
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, hasPassword: true }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: async () =>
            JSON.stringify({
              version: 1,
              configs: [{ name: "prod", host: "example.com", user: "deploy", root: "/srv/app", secrets: { password: "s3cret" } }],
            }),
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: neverCalled,
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );
    await slot.findByText("Default");
    fireEvent.click(screen.getByRole("button", { name: "Export configs" }));
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));
    const request = saveFileMock.mock.calls[0]![0];
    const blobText = (blob: Blob) => new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    expect(JSON.parse(await blobText(request.blob!))).toEqual({
      version: 1,
      configs: [{ name: "prod", host: "example.com", user: "deploy", root: "/srv/app", secrets: { password: "s3cret" } }],
    });
    slot.lifecycle.unmount();
  });

  it("imports configs from pasted JSON (upsert on the server)", async () => {
    const imported: Array<{ configs: Array<{ name: string; host: string }> }> = [];
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW }] }),
          configs_save: neverCalled,
          configs_import: async ({ configs }) => {
            imported.push({ configs });
            return { added: 1, updated: 0, configs: [] };
          },
          configs_export: async () => JSON.stringify({ version: 1, configs: [] }),

          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: neverCalled,
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );
    await slot.findByText("Default");

    fireEvent.click(screen.getByRole("button", { name: "Import configs" }));
    fireEvent.change(await screen.findByLabelText("Connection JSON"), {
      target: {
        value: JSON.stringify({
          version: 1,
          configs: [{ name: "dev", host: "dev.example.com" }],
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(imported).toEqual([{ configs: [{ name: "dev", host: "dev.example.com" }] }]),
    );
    slot.lifecycle.unmount();
  });
});

describe("SSH FS browser", () => {
  it("creates files and folders from the right-click context menu", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const mkdirs: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "a.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: ({ path }: { path: string }) => {
        mkdirs.push(path);
        return { created: true };
      },
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("a.txt");

    // Right-clicking a file opens the create menu; the file's parent dir is
    // the current directory (root), so the description shows "/".
    fireEvent.contextMenu(screen.getByRole("button", { name: "a.txt" }));
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    expect(await screen.findByText("In /")).toBeTruthy();
    // Entering a name creates the file in the right-clicked folder's parent
    // directory — here, the root (same as cwd).
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "notes.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes).toEqual([{ path: "notes.txt", content: "" }]));

    // Right-clicking a folder creates inside that folder, not cwd.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "New folder" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    expect(await screen.findByText("In docs")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New folder" }), {
      target: { value: "src" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(mkdirs).toEqual(["docs/src"]));
    slot.lifecycle.unmount();
  });

  it("downloads a file or folder from the context menu after confirmation", async () => {
    saveFileMock.mockClear();
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "a.txt", kind: "file", size: 12, mtimeMs: 1, mode: 0o100644 },
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs, pluginId: "project-workspace" },
    );
    await slot.findByText("a.txt");

    // A file asks for confirmation before the download starts.
    fireEvent.contextMenu(screen.getByRole("button", { name: "a.txt" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download file" }));
    expect(await screen.findByText("Download a.txt?")).toBeTruthy();
    expect(saveFileMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));
    expect(saveFileMock).toHaveBeenCalledWith({
      fileName: "a.txt",
      url: expect.stringContaining(
        "/api/v1/plugins/project-workspace/http/download?mount=prod&path=a.txt",
      ),
    });

    // A folder is offered as a ZIP download.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download folder" }));
    expect(await screen.findByText("Download docs?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(2));
    expect(saveFileMock).toHaveBeenLastCalledWith({
      fileName: "docs.zip",
      url: expect.stringContaining("mount=prod&path=docs"),
    });
    slot.lifecycle.unmount();
  });

  it("uploads multiple files and shows them in the Upload Status section", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const listCalls: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => {
        listCalls.push(path);
        return {
          path,
          entries: [{ name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }] as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const fakeFile = (name: string, content: string) =>
      ({
        name,
        size: content.length,
        slice: (start: number, end: number) => ({
          arrayBuffer: async () =>
            new TextEncoder().encode(content.slice(start, end)).buffer,
        }),
      }) as unknown as File;

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs, pluginId: "project-workspace" },
    );
    await slot.findByText("docs");

    // Pick two files while right-clicking the docs folder: both upload into it.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Upload file" }));
    const fileInput = slot.container.querySelector<HTMLInputElement>(
      'input[aria-label="Choose files to upload"]',
    );
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, {
      target: { files: [fakeFile("a.txt", "hello"), fakeFile("b.txt", "world!")] },
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("path=docs%2Fa.txt"))).toBe(true);
    expect(urls.some((url) => url.includes("path=docs%2Fb.txt"))).toBe(true);

    // The left sidebar lists both uploads and settles to Done.
    expect(await screen.findByText("Upload Status")).toBeTruthy();
    expect(await screen.findByText("a.txt")).toBeTruthy();
    expect(await screen.findByText("b.txt")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("Done").length).toBe(2));

    // The listing refreshes after the uploads finish.
    await waitFor(() =>
      expect(listCalls.filter((path) => path === ".").length).toBeGreaterThan(1),
    );

    // The trash icon clears finished rows after confirmation.
    fireEvent.click(screen.getByRole("button", { name: "Clear finished transfers" }));
    expect(await screen.findByText("Clear finished uploads?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(screen.queryByText("a.txt")).toBeNull());
    expect(await screen.findByText(/No uploads yet/)).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("cancels a running upload from the Upload Status section", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [{ name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const file = {
      name: "big.bin",
      size: 8,
      slice: (start: number, end: number) => ({
        arrayBuffer: async () => new Uint8Array(end - start).buffer,
      }),
    } as unknown as File;

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs, pluginId: "project-workspace" },
    );
    await slot.findByText("docs");

    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Upload file" }));
    const fileInput = slot.container.querySelector<HTMLInputElement>(
      'input[aria-label="Choose files to upload"]',
    );
    fireEvent.change(fileInput!, { target: { files: [file] } });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const cancelButton = await screen.findByRole("button", {
      name: "Cancel upload of big.bin",
    });
    fireEvent.click(cancelButton);
    expect(await screen.findByText("Canceled")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("opens a remote terminal on the right-clicked folder via context menu", async () => {
    const stubs = {
      configs_list: () => ({
        configs: [{ ...PROD_VIEW, connected: true }],
      }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // Right-click the folder → "Open terminal" appears in the context menu.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "Open terminal" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open terminal" }));

    // The terminal tab opens with the right-clicked folder's path and an SSH
    // endpoint prefix so tabs for different hosts are distinguishable.
    await waitFor(() => {
      expect(slot.experimental_panelCalls).toContainEqual({
        method: "openTab",
        options: expect.objectContaining({
          tab: expect.objectContaining({ id: "terminal" }),
          params: { mount: "prod", path: "docs" },
          title: "deploy@example.com:22 · docs",
        }),
      });
    });
    slot.lifecycle.unmount();
  });

  it("creates a file in the right-clicked folder (not cwd)", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // Right-click the folder, choose New file, and verify it lands inside docs/.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    expect(await screen.findByText("In docs")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "readme.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes).toEqual([{ path: "docs/readme.md", content: "" }]));
    slot.lifecycle.unmount();
  });

  it("creates in cwd when right-clicking empty space in the listing", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
          { name: "app.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // Right-click the list container (empty space) — contextFolder stays null,
    // so the create target is the current directory.
    // The browser listing ul has "divide-y", the mount panel ul has "space-y-1".
    const lists = screen.getAllByRole("list");
    const list = lists.find((el) => (el as HTMLElement).className.includes("divide-y"))!;
    fireEvent.contextMenu(list);
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    expect(await screen.findByText("In /")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "root.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes).toEqual([{ path: "root.txt", content: "" }]));
    slot.lifecycle.unmount();
  });

  it("doesn't get stuck loading after creating a file in an expanded folder", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { mount: string; path: string }) => {
        if (path === "." || path === "") {
          return {
            path: ".",
            entries: [
              { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
            ] as FsEntry[],
            truncated: false,
          };
        }
        // Expanded subfolder children.
        return {
          path,
          entries: [
            { name: "child.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
          ] as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // Expand the folder so its children load in place.
    fireEvent.click(screen.getByRole("button", { name: "Expand docs" }));
    await screen.findByText("child.txt");

    // Right-click the folder, create a file inside it — this triggers
    // invalidate(), which must clear the children cache so the expanded
    // folder's children reload instead of staying in "Loading".
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "newfile.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes).toEqual([{ path: "docs/newfile.txt", content: "" }]));

    // The expanded folder must still show its children, not a stuck "Loading".
    await screen.findByText("child.txt");
    expect(screen.queryByText(/Loading docs/)).toBeNull();
    slot.lifecycle.unmount();
  });

  it("creates inside an expanded folder even when cwd has a same-named file", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { mount: string; path: string }) => ({
        path,
        entries:
          path === "." || path === ""
            ? ([
                { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
                { name: "test.txt", kind: "file", size: 3, mtimeMs: 1, mode: 0o100644 },
              ] as FsEntry[])
            : ([] as FsEntry[]),
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // The root already has test.txt; the target folder (docs) is empty.
    fireEvent.click(screen.getByRole("button", { name: "Expand docs" }));
    await screen.findByText("Empty");

    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    expect(await screen.findByText("In docs")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "test.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(writes).toEqual([{ path: "docs/test.txt", content: "" }]));
    expect(screen.queryByText('"test.txt" already exists here')).toBeNull();
    slot.lifecycle.unmount();
  });

  it("rejects a duplicate name inside a folder that is not expanded", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { mount: string; path: string }) => ({
        path,
        entries:
          path === "." || path === ""
            ? ([{ name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 }] as FsEntry[])
            : ([{ name: "test.txt", kind: "file", size: 3, mtimeMs: 1, mode: 0o100644 }] as FsEntry[]),
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: ({ path, content }: { path: string; content: string }) => {
        writes.push({ path, content });
        return { size: content.length, mtimeMs: 2 };
      },
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // The folder's children are not loaded yet: the duplicate check must list
    // the target folder instead of trusting the (unrelated) cwd listing.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "New file" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    expect(await screen.findByText("In docs")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New file" }), {
      target: { value: "test.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByText('"test.txt" already exists here')).toBeTruthy();
    expect(writes).toEqual([]);
    slot.lifecycle.unmount();
  });

  it("filters the listing by file and folder name", async () => {
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "alpha.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
          { name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
          { name: "cfg.ini", kind: "file", size: 2, mtimeMs: 1, mode: 0o100644 },
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("alpha.txt");

    // Files and folders both filter; non-matching entries disappear.
    const filterInput = screen.getByRole("textbox", { name: "Filter by name" });
    fireEvent.change(filterInput, { target: { value: "a" } });
    await waitFor(() => expect(screen.getByText("alpha.txt")).toBeTruthy());
    expect(screen.getByText("apps")).toBeTruthy();
    expect(screen.queryByText("cfg.ini")).toBeNull();
    expect(screen.queryByText("docs")).toBeNull();

    // Clearing restores the full listing.
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(screen.getByText("cfg.ini")).toBeTruthy());

    // A filter without hits shows the no-matches state.
    fireEvent.change(filterInput, { target: { value: "zzz" } });
    await waitFor(() => expect(screen.getByText(/No matches for/)).toBeTruthy());
    expect(screen.queryByText("apps")).toBeNull();
    slot.lifecycle.unmount();
  });
  it("keeps an expanded folder visible when a matching item is nested inside it", async () => {
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { path: string }) => ({
        path,
        entries: (path === "."
          ? [
              { name: "apps", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
              { name: "cfg.ini", kind: "file", size: 2, mtimeMs: 1, mode: 0o100644 },
            ]
          : path === "apps"
            ? [
                { name: "alpha.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
                { name: "readme.md", kind: "file", size: 3, mtimeMs: 1, mode: 0o100644 },
              ]
            : []) as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("apps");
    fireEvent.click(screen.getByRole("button", { name: "Expand apps" }));
    await slot.findByText("readme.md");

    // "apps" doesn't match "alpha", but it is the expanded ancestor of a
    // matching file: keep it visible and hide only the non-matching sibling.
    const filterInput = screen.getByRole("textbox", { name: "Filter by name" });
    fireEvent.change(filterInput, { target: { value: "alpha" } });
    await waitFor(() => expect(screen.getByText("alpha.txt")).toBeTruthy());
    expect(screen.getByText("apps")).toBeTruthy();
    expect(screen.queryByText("readme.md")).toBeNull();
    expect(screen.queryByText("cfg.ini")).toBeNull();

    // A query with no hits in the expanded subtree still shows the empty state.
    fireEvent.change(filterInput, { target: { value: "zzz" } });
    await waitFor(() => expect(screen.getByText(/No matches for/)).toBeTruthy());
    expect(screen.queryByText("apps")).toBeNull();
    slot.lifecycle.unmount();
  });
  it("renames entries from the right-click context menu", async () => {
    const renames: Array<{ from: string; to: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "old.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: ({ from, to }: { from: string; to: string }) => {
        renames.push({ from, to });
        return { renamed: true };
      },
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("old.txt");

    // Right-click opens the context menu with Rename/Delete entries.
    fireEvent.contextMenu(screen.getByRole("button", { name: "old.txt" }));
    await screen.findByRole("menuitem", { name: "Rename" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));

    // The rename dialog prefills the current name and writes to the entry's
    // full path (not joinRel(cwd, name), which breaks for nested entries).
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("input")?.value).toBe("old.txt");
    fireEvent.change(screen.getByRole("textbox", { name: "Rename" }), {
      target: { value: "new.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(renames).toEqual([{ from: "old.txt", to: "new.txt" }]));
    slot.lifecycle.unmount();
  });

  it("copies relative and absolute paths from the context menu", async () => {
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // No separator lines: the menu is a single uninterrupted stack of items.
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "Copy Relative Path" });
    expect(screen.queryByRole("separator")).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Relative Path" }));
    await waitFor(() =>
      expect(copyToClipboardMock).toHaveBeenLastCalledWith({ text: "docs" }),
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    await screen.findByRole("menuitem", { name: "Copy Path" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Path" }));
    await waitFor(() =>
      expect(copyToClipboardMock).toHaveBeenLastCalledWith({ text: "/srv/app/docs" }),
    );
    slot.lifecycle.unmount();
  });

  it("renames expanded children via context menu", async () => {
    const renames: Array<{ from: string; to: string }> = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { mount: string; path: string }) => {
        if (path === "." || path === "") {
          return {
            path: ".",
            entries: [
              { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
            ] as FsEntry[],
            truncated: false,
          };
        }
        return {
          path,
          entries: [
            { name: "child.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
          ] as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: neverCalled,
      fs_rename: ({ from, to }: { from: string; to: string }) => {
        renames.push({ from, to });
        return { renamed: true };
      },
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    // Expand the folder so its children render inline.
    fireEvent.click(screen.getByRole("button", { name: "Expand docs" }));
    await screen.findByText("child.txt");

    // Right-click the expanded child (depth > 0) — the old code only had
    // hover buttons for depth === 0; now the context menu works for all rows.
    fireEvent.contextMenu(screen.getByRole("button", { name: "child.txt" }));
    await screen.findByRole("menuitem", { name: "Rename" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));

    // Rename to a sibling name: parent is "docs", so `to` = "docs/new.txt".
    fireEvent.change(screen.getByRole("textbox", { name: "Rename" }), {
      target: { value: "new.txt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(renames).toEqual([{ from: "docs/child.txt", to: "docs/new.txt" }]),
    );
    slot.lifecycle.unmount();
  });

  it("deletes entries from the right-click context menu", async () => {
    const deletes: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "a.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: ({ path }: { mount: string; path: string }) => {
        deletes.push(path);
        return { removed: true };
      },
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("a.txt");

    fireEvent.contextMenu(screen.getByRole("button", { name: "a.txt" }));
    await screen.findByRole("menuitem", { name: "Delete" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    const confirmDialog = await screen.findByText(/Delete a\.txt?/);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deletes).toEqual(["a.txt"]));
    slot.lifecycle.unmount();
  });

  it("deletes expanded children via context menu", async () => {
    const deletes: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: ({ path }: { mount: string; path: string }) => {
        if (path === "." || path === "") {
          return {
            path: ".",
            entries: [
              { name: "docs", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 },
            ] as FsEntry[],
            truncated: false,
          };
        }
        return {
          path,
          entries: [
            { name: "child.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
          ] as FsEntry[],
          truncated: false,
        };
      },
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: ({ path }: { mount: string; path: string }) => {
        deletes.push(path);
        return { removed: true };
      },
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("docs");

    fireEvent.click(screen.getByRole("button", { name: "Expand docs" }));
    await screen.findByText("child.txt");

    fireEvent.contextMenu(screen.getByRole("button", { name: "child.txt" }));
    await screen.findByRole("menuitem", { name: "Delete" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    const confirmDialog = await screen.findByText(/Delete child\.txt?/);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deletes).toEqual(["docs/child.txt"]));
    slot.lifecycle.unmount();
  });

  it("skips the delete confirmation when the setting is off", async () => {
    const deletes: string[] = [];
    const stubs = {
      configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
      configs_save: neverCalled,
      configs_import: neverCalled,
      configs_export: neverCalled,
      secrets_set: neverCalled,
      settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: false }),
      mounts_connect: neverCalled,
      mounts_disconnect: neverCalled,
      mounts_test: neverCalled,
      fs_list: () => ({
        path: ".",
        entries: [
          { name: "b.txt", kind: "file", size: 1, mtimeMs: 1, mode: 0o100644 },
        ] as FsEntry[],
        truncated: false,
      }),
      fs_read: neverCalled,
      fs_write: neverCalled,
      fs_mkdir: neverCalled,
      fs_delete: ({ path }: { mount: string; path: string }) => {
        deletes.push(path);
        return { removed: true };
      },
      fs_rename: neverCalled,
      terminal_open: neverCalled,
      tmux_list: neverCalled,
      tmux_create: neverCalled,
      tmux_reconnect: neverCalled,
      tmux_delete: neverCalled,
      terminal_write: neverCalled,
      terminal_resize: neverCalled,
      terminal_close: neverCalled,
    };

    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      { experimental_rpcContract: rpcContract, rpc: stubs },
    );
    await slot.findByText("b.txt");

    fireEvent.contextMenu(screen.getByRole("button", { name: "b.txt" }));
    await screen.findByRole("menuitem", { name: "Delete" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    expect(screen.queryByText(/Delete b\.txt?/)).toBeNull();
    await waitFor(() => expect(deletes).toEqual(["b.txt"]));
    slot.lifecycle.unmount();
  });

  it("hides tmux sessions UI when enableTmux is false", async () => {
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: () => ({ path: ".", entries: [], truncated: false }),
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );

    await expandAllGroups();
    await screen.findByText(/example\.com/);
    expect(screen.queryByText("Tmux sessions")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("offers a new-thread chat icon only for tmux sessions still running ssh", async () => {
    const spawn = vi.fn(async () => ({ id: "thr_new" }));
    const reconnect = vi.fn(async () => ({ reconnected: true }));
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        context: { projectId: "proj_1" },
        sdk: { threads: { spawn: spawn as never } },
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: true, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: () => ({ path: ".", entries: [], truncated: false }),
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: () => ({
            sessions: [
              { name: "prod-live", windows: 1, attached: false, createdAt: 1, ssh: true, health: "connected" },
              { name: "prod-dead", windows: 1, attached: false, createdAt: 1, ssh: false, health: "disconnected" },
            ],
          }),
          tmux_create: neverCalled,
          tmux_reconnect: reconnect,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );

    await expandAllGroups();
    await screen.findByText(/example\.com/);
    await screen.findByText("Tmux sessions");
    fireEvent.click(screen.getByRole("button", { name: "Expand tmux sessions for prod" }));
    const chat = await screen.findByRole("button", {
      name: 'Chat about prod via tmux session "prod-live"',
    });
    expect(
      screen.queryByRole("button", { name: 'Chat about prod via tmux session "prod-dead"' }),
    ).toBeNull();

    // A session whose ssh dropped shows a reconnect affordance instead, which
    // respawns the pane's ssh without recreating the session.
    const reconnectButton = screen.getByRole("button", {
      name: 'Reconnect SSH for tmux session "prod-dead"',
    });
    fireEvent.click(reconnectButton);
    await waitFor(() =>
      expect(reconnect).toHaveBeenCalledWith({ name: "prod", session: "prod-dead" }),
    );

    fireEvent.click(chat);
    await waitFor(() =>
      expect(spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj_1",
          environment: { type: "project-default" },
        }),
      ),
    );
    await waitFor(() =>
      expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_new" }]),
    );
    slot.lifecycle.unmount();
  });

  it("toasts a lost mount connection and its automatic recovery", async () => {
    let connected = true;
    let reconnectCalls = 0;
    // The mount was connected before, so the page considers it recoverable.
    markMountConnected("prod");
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, connected }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
          mounts_connect: async () => {
            reconnectCalls += 1;
            connected = true;
            return { connected: true, root: "/srv/app", user: "deploy", host: "example.com", port: 22 };
          },
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: ({ path }: { path: string }) => ({ path, entries: [], truncated: false }),
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: neverCalled,
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );

    await expandAllGroups();
    await slot.findByText(/example\.com/);
    connected = false;
    await slot.behavior.emitRealtime("project-workspace-changed", {
      kind: "state",
      name: "prod",
      connected: false,
      reason: "lost",
    });

    await waitFor(() =>
      expect(toastMock.info).toHaveBeenCalledWith("Connection to prod lost — reconnecting…"),
    );
    await waitFor(() => expect(reconnectCalls).toBe(1));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Reconnected prod"));
    slot.lifecycle.unmount();
  });

  it("toasts when a tmux session's ssh connection drops", async () => {
    let dropped = false;
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0]!,
      { subPath: "" },
      {
        experimental_rpcContract: rpcContract,
        rpc: {
          configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: true }] }),
          configs_save: neverCalled,
          configs_import: neverCalled,
          configs_export: neverCalled,
          secrets_set: neverCalled,
          settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: true, confirmDelete: true }),
          mounts_connect: neverCalled,
          mounts_disconnect: neverCalled,
          mounts_test: neverCalled,
          fs_list: ({ path }: { path: string }) => ({ path, entries: [], truncated: false }),
          fs_read: neverCalled,
          fs_write: neverCalled,
          fs_mkdir: neverCalled,
          fs_delete: neverCalled,
          fs_rename: neverCalled,
          terminal_open: neverCalled,
          tmux_list: () => ({
            sessions: [
              {
                name: "prod-live",
                windows: 1,
                attached: false,
                createdAt: 1,
                ssh: !dropped,
                health: dropped ? ("disconnected" as const) : ("connected" as const),
              },
            ],
          }),
          tmux_create: neverCalled,
          tmux_reconnect: neverCalled,
          tmux_delete: neverCalled,
          terminal_write: neverCalled,
          terminal_resize: neverCalled,
          terminal_close: neverCalled,
        },
      },
    );

    await expandAllGroups();
    await slot.findByText(/example\.com/);
    fireEvent.click(screen.getByRole("button", { name: "Expand tmux sessions for prod" }));
    await slot.findByText("prod-live");
    expect(toastMock.info).not.toHaveBeenCalled();

    // Toggling re-runs the poll effect immediately with the new snapshot.
    dropped = true;
    fireEvent.click(screen.getByRole("button", { name: "Collapse tmux sessions for prod" }));
    await waitFor(() =>
      expect(toastMock.info).toHaveBeenCalledWith(
        'SSH connection in tmux session "prod-live" dropped — reconnect to restore it.',
      ),
    );
    slot.lifecycle.unmount();
  });
});

describe("Remote file editor", () => {
  /** Wait for the CodeMirror view and return it. */
  const findEditor = async (container: HTMLElement): Promise<EditorView> => {
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    );
    if (view === null) throw new Error("CodeMirror view not found");
    return view;
  };

  const setDocument = async (view: EditorView, value: string) => {
    await act(async () => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
      });
    });
  };

  const editorRpc = (options: {
    path: string;
    content: string;
    isBinary?: boolean;
    write?: (content: string) => void;
  }) => ({
    configs_list: neverCalled,
    configs_save: neverCalled,
    configs_import: neverCalled,
    configs_export: neverCalled,
    secrets_set: neverCalled,
    settings_get: neverCalled,
    mounts_connect: neverCalled,
    mounts_disconnect: neverCalled,
    mounts_test: neverCalled,
    fs_list: neverCalled,
    fs_read: () => ({
      path: options.path,
      content: options.content,
      size: options.content.length,
      mtimeMs: 1_700_000_000_000,
      isBinary: options.isBinary ?? false,
    }),
    fs_write: ({ content }: { content: string }) => {
      options.write?.(content);
      return { size: content.length, mtimeMs: 1_700_000_001_000 };
    },
    fs_mkdir: neverCalled,
    fs_delete: neverCalled,
    fs_rename: neverCalled,
    terminal_open: neverCalled,
    tmux_list: neverCalled,
    tmux_create: neverCalled,
    tmux_reconnect: neverCalled,
    tmux_delete: neverCalled,
    terminal_write: neverCalled,
    terminal_resize: neverCalled,
    terminal_close: neverCalled,
  });

  it("loads, edits, and saves a file over RPC", async () => {
    const writes: string[] = [];
    const slot = renderSlot<
      { subPath: string; params: unknown },
      typeof rpcContract
    >(
      { component: RemoteFileEditor },
      { subPath: "", params: { mount: "prod", path: "README.md" } },
      {
        experimental_rpcContract: rpcContract,
        rpc: editorRpc({
          path: "README.md",
          content: "# Hello\n",
          write: (content) => writes.push(content),
        }),
      },
    );

    await slot.findByText("prod:README.md");
    const view = await findEditor(slot.container);
    // The .md filename resolves a Markdown parser from language-data.
    await waitFor(() => expect(syntaxTree(view.state).length).toBeGreaterThan(0));
    expect(view.state.facet(language)?.name).toBe("markdown");

    await setDocument(view, "# Hello world\n");
    expect(view.state.doc.toString()).toBe("# Hello world\n");

    const save = screen.getByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(writes).toEqual(["# Hello world\n"]));

    // Ctrl/Cmd+S saves through the editor keymap.
    await setDocument(view, "# Hello again\n");
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.keyDown(view.contentDOM, { key: "s", ctrlKey: true });
    await waitFor(() =>
      expect(writes).toEqual(["# Hello world\n", "# Hello again\n"]),
    );
    slot.lifecycle.unmount();
  });

  it("restores an unsaved draft when the tab remounts", async () => {
    const props = { subPath: "", params: { mount: "prod", path: "README.md" } };
    const rpc = editorRpc({ path: "README.md", content: "# Hello\n" });

    const first = renderSlot<{ subPath: string; params: unknown }, typeof rpcContract>(
      { component: RemoteFileEditor },
      props,
      { experimental_rpcContract: rpcContract, rpc },
    );
    await first.findByText("prod:README.md");
    const firstView = await findEditor(first.container);
    await setDocument(firstView, "# Hello world\n");
    expect(getDirtyDraft("prod", "README.md")?.content).toBe("# Hello world\n");
    first.lifecycle.unmount(); // "switch away to another tab"

    const second = renderSlot<{ subPath: string; params: unknown }, typeof rpcContract>(
      { component: RemoteFileEditor },
      props,
      { experimental_rpcContract: rpcContract, rpc },
    );
    await second.findByText("prod:README.md");
    const secondView = await findEditor(second.container);
    expect(secondView.state.doc.toString()).toBe("# Hello world\n");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    second.lifecycle.unmount();
  });

  it("marks binary files as uneditable", async () => {
    const slot = renderSlot<
      { subPath: string; params: unknown },
      typeof rpcContract
    >(
      { component: RemoteFileEditor },
      { subPath: "", params: { mount: "prod", path: "logo.png" } },
      {
        experimental_rpcContract: rpcContract,
        rpc: editorRpc({ path: "logo.png", content: "", isBinary: true }),
      },
    );
    await slot.findByText(/binary file/i);
    expect(screen.queryByRole("textbox")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("uses CodeMirror's built-in find and replace panel", async () => {
    const writes: string[] = [];
    const slot = renderSlot<
      { subPath: string; params: unknown },
      typeof rpcContract
    >(
      { component: RemoteFileEditor },
      { subPath: "", params: { mount: "prod", path: "README.md" } },
      {
        experimental_rpcContract: rpcContract,
        rpc: editorRpc({
          path: "README.md",
          content: "# Hello world\nhello again\n",
          write: (content) => writes.push(content),
        }),
      },
    );

    await slot.findByText("prod:README.md");
    const view = await findEditor(slot.container);

    // Ctrl/Cmd+F opens the stock CodeMirror search panel.
    fireEvent.keyDown(view.contentDOM, { key: "f", ctrlKey: true });
    const findInput = await screen.findByRole("textbox", { name: "Find" });
    expect(screen.getByRole("button", { name: "next" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "replace all" })).toBeTruthy();

    // Both case-insensitive matches are highlighted; next selects one.
    fireEvent.change(findInput, { target: { value: "hello" } });
    fireEvent.keyUp(findInput, { key: "o" });
    await waitFor(() =>
      expect(slot.container.querySelectorAll(".cm-searchMatch")).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "next" }));
    await waitFor(() =>
      expect(slot.container.querySelectorAll(".cm-searchMatch-selected")).toHaveLength(1),
    );

    // Replace All swaps every match through the built-in panel.
    const replaceInput = screen.getByRole("textbox", { name: "Replace" });
    fireEvent.change(replaceInput, { target: { value: "Hi" } });
    fireEvent.keyUp(replaceInput, { key: "i" });
    fireEvent.click(screen.getByRole("button", { name: "replace all" }));
    await waitFor(() =>
      expect(view.state.doc.toString()).toBe("# Hi world\nHi again\n"),
    );

    // Escape closes the panel and removes the highlights.
    fireEvent.keyDown(findInput, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Find" })).toBeNull(),
    );
    expect(slot.container.querySelectorAll(".cm-searchMatch")).toHaveLength(0);

    // Ctrl/Cmd+H reopens the same panel (with the built-in replace row).
    fireEvent.keyDown(view.contentDOM, { key: "h", ctrlKey: true });
    await screen.findByRole("textbox", { name: "Replace" });
    slot.lifecycle.unmount();
  });

  it("renders the copyable toolbar path", async () => {
    const longMount = "devops@10.0.7.127";
    const longPath = "home/devops/jns_65/filevalidator/test1.txt";
    const fullPath = `${longMount}:${longPath}`;

    const slot = renderSlot<{ subPath: string; params: unknown }, typeof rpcContract>(
      { component: RemoteFileEditor },
      { subPath: "", params: { mount: longMount, path: longPath } },
      {
        experimental_rpcContract: rpcContract,
        rpc: editorRpc({
          path: longPath,
          content: "hello world\n",
        }),
      },
    );

    await slot.findByText(fullPath);
    // Like the CodeMirror file opener, the path is a copy button and the
    // browser front-truncates it (`.../filevalidator/test1.txt`).
    const copy = screen.getByRole("button", { name: "Copy file path" });
    expect(copy.textContent).toBe(fullPath);
    expect(copy.getAttribute("title")).toBe("Copy file path");

    slot.lifecycle.unmount();
  });
});
