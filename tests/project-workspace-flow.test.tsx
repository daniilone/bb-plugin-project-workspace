// @vitest-environment jsdom
import { workspaceGitContract } from "../lib/git-contract";
import { app, expandAllGroups, goToFolder, neverCalled, PROD_VIEW } from "./app-test-harness";
import { File as NodeFile } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type * as SdkApp from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import { WorkspacePage } from "../components/workspace-page";
import { WorkspaceSidebar } from "../components/workspace-sidebar";

describe("Project Workspace end to end", () => {
  it("opens project threads, edits local files, and transfers matching paths", async () => {
    const fileModes = () => within(screen.getByRole("group", { name: "File browser" }));
    const showMode = (name: "Local" | "Server") => fireEvent.click(fileModes().getByRole("button", { name }));
    const openFileSettings = () => {
      const summary = screen.getByTitle("Connection, mapping and comparison");
      if (!summary.closest("details")?.open) fireEvent.click(summary);
    };
    const openDeployment = async () => {
      fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Deployment" }), { key: "ArrowRight" });
    };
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
    const writeServer = vi.fn(({ content }: { content: string }) => ({ size: content.length, mtimeMs: null }));
    const mappedFilePath = "/workspace/main/src/site/remote.txt";
    const projectFiles = new Map([
      ["/workspace/main/outside-mapping.txt", ""],
      [mappedFilePath, "from local!"],
      ["/workspace/main/src/site/draft.txt", ""],
      ["C:\\workspace\\other\\other-project.txt", "other project"],
    ]);
    const projectDirectories = new Map<string, string[]>([
      ["/workspace/main", ["src", "outside-mapping.txt"]],
      ["/workspace/main/src", ["site"]],
      ["/workspace/main/src/site", ["sub", "remote.txt", "draft.txt", "cache"]],
      ["/workspace/main/src/site/sub", []],
      ["/workspace/main/src/site/cache", []],
      ["C:\\workspace\\other", ["other-project.txt"]],
    ]);
    const projectGet = vi.fn(async ({ projectId }: { projectId: string }) => ({
      sources: projectId === "proj_main"
        ? [{ id: "source_extra", path: "/worktree", hostId: "host_extra", isDefault: false },
          { id: "source_main", path: "/workspace/main", hostId: "host_main", isDefault: true }]
        : [{ id: "source_other", path: "C:\\workspace\\other", hostId: "host_other", isDefault: true }],
    }) as Awaited<ReturnType<ReturnType<typeof SdkApp.useSdk>["projects"]["get"]>>);
    const projectDirectory = vi.fn(async ({ path = "" }: { path?: string }) => {
      const names = projectDirectories.get(path);
      if (names === undefined) throw new Error("ENOENT: " + path);
      return {
        directory: path, parent: null, roots: [],
        entries: names.map((name) => {
          const child = path + (path.includes("\\") ? "\\" : "/") + name;
          const content = projectFiles.get(child);
          return {
            name, path: child, kind: projectDirectories.has(child) ? "directory" as const : "file" as const,
            ...(content === undefined ? {} : { size: Buffer.byteLength(content) }),
          };
        }),
      };
    });
    const readProjectFile = vi.fn(async ({ path }: { path: string }) => {
      const content = projectFiles.get(path);
      if (content === undefined) throw new Error(projectDirectories.has(path) ? "Not a file" : "ENOENT: " + path);
      return { path, content, contentEncoding: "utf8" as const, sizeBytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
    });
    const writeProjectFile = vi.fn(async ({ path, content }: { path: string; content: string }) => {
      const bytes = Buffer.from(content, "base64");
      projectFiles.set(path, bytes.toString());
      return { outcome: "written" as const, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    const projectSettings = new Map<string, unknown>();
    const fetchTransfer = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes("/project-sections?")) return makeResponse.json({});
      if (url.includes("/project-workspace?")) {
        const id = new URL(url, "https://bb.test").searchParams.get("project")!;
        if (options?.method === "POST") projectSettings.set(id, JSON.parse(String(options.body)));
        return makeResponse.json({ workspace: projectSettings.get(id) ?? null });
      }
      if (options?.method === "POST") return makeResponse.json({});
      return new makeResponse("from server");
    });
    vi.stubGlobal("showDirectoryPicker", pickFolder);
    vi.stubGlobal("fetch", fetchTransfer);
    vi.stubGlobal("crypto", webcrypto);
    const sidebarRow = (id: string, projectId: string, displayTitle: string, extra: Partial<SdkApp.PluginSidebarThread> = {}) => ({
      id, projectId, displayTitle, title: displayTitle, titleFallback: null,
      isArchived: false, isHidden: false, isPinned: false, sectionId: null, isUnread: false,
      parentThreadId: null, status: "idle", runtimeStatus: "idle",
      activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
      hasPendingInteraction: false, queuedWork: "none", indicator: "none", indicatorLabel: null, ...extra,
    }) as SdkApp.PluginSidebarThread;
    const sidebarRows = [
      sidebarRow("thr_demo", "proj_main", "Project discussion"),
      sidebarRow("thr_pinned", "proj_main", "Pinned discussion", { isPinned: true, isUnread: true }),
      sidebarRow("thr_section", "proj_main", "Work discussion", { sectionId: "sec_work" }),
      sidebarRow("thr_archived", "proj_main", "Archived discussion", { isArchived: true }),
      sidebarRow("thr_other_archived", "proj_other", "Other archived discussion", { isArchived: true }),
      sidebarRow("thr_other", "proj_other", "Other discussion"),
    ];
    const readyThread = (id: string, projectId: string): SdkApp.ExperimentalThreadState => ({
      status: "ready",
      thread: { id, projectId } as SdkApp.ExperimentalThread,
    });
    const threadStates = {
      thr_demo: readyThread("thr_demo", "proj_main"),
      thr_other: readyThread("thr_other", "proj_other"),
      thr_workspace: readyThread("thr_workspace", "proj_main"),
    };
    const renameThread = vi.fn();
    const spawnThread = vi.fn(async () => {
      sidebarRows.unshift(sidebarRow("thr_workspace", "proj_main", "Workspace discussion"));
      return { id: "thr_workspace" } as never;
    });
    const connectCalls: string[] = [];
    let connected = true;
    let remoteSize = 11;
    const serverDirectoryReads: string[] = [];
    const contract = { ...rpcContract, project_directory: workspaceGitContract.project_directory };
    const options: NonNullable<Parameters<typeof renderSlot<{ subPath: string }, typeof contract>>[2]> = {
        experimental_rpcContract: contract,
        sdk: { projects: {
          list: async () => [
            { id: "proj_main", name: "Main site" },
            { id: "proj_other", name: "Other site" },
          ] as never,
          get: projectGet,
        }, environments: { list: async () => [] }, files: { read: readProjectFile, write: writeProjectFile }, threads: { spawn: spawnThread } },
        sidebarThreads: { threads: sidebarRows, sections: [{ id: "sec_work", name: "Work", createdAt: 0, updatedAt: 0 }] },
        threads: threadStates,
        threadActions: (thread) => [{
          key: "bb--core/rename", pluginId: "bb--core", group: "organize",
          action: { label: "Rename", icon: "Pencil", run: async () => { renameThread(thread.id); } },
        }],
        rpc: {
          project_directory: ({ sourceId, path }) => {
            const other = sourceId === "source_other";
            const root = other ? "C:\\workspace\\other" : "/workspace/main";
            const separator = other ? "\\" : "/";
            return projectDirectory({ path: path === "" ? root : root + separator + path.replaceAll("/", separator) });
          },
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
          mounts_disconnect: () => {
            connected = false;
            return { disconnected: true };
          },
          mounts_test: neverCalled,
          fs_index: () => { throw new Error("unexpected fs_index"); },
          fs_search: neverCalled,
      fs_list: ({ path }) => {
            serverDirectoryReads.push(path);
            return {
              path,
              entries: path === "docs"
                ? [
                    { name: "remote.txt", kind: "file", size: remoteSize, mtimeMs: null, mode: null },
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
            };
          },
          fs_read: ({ path }) => ({ path, content: "from server", size: 11, mtimeMs: null, isBinary: false }),
          fs_write: writeServer,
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
    vi.stubGlobal("File", NodeFile);
    projectSettings.set("proj_main", { mount: "prod", activeMapping: "", mappings: [] });
    let slot = renderSlot(app.navPanels[0]!, { subPath: "" }, options);
    fireEvent.click(await screen.findByRole("button", { name: "Main site" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main/threads" } });
    expect(screen.getByRole("button", { name: "Other site" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Local files" })).toBeNull();
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main/threads" />);
    const defaultComposer = await screen.findByTestId("bb-new-thread-composer");
    expect(defaultComposer.getAttribute("data-default-project-id")).toBe("proj_main");
    expect(screen.queryByTestId("bb-thread-chat")).toBeNull();
    expect((await screen.findByRole("button", { name: "Project discussion" })).getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("heading", { name: "Pinned" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Other discussion" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Project discussion" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(renameThread).toHaveBeenCalledWith("thr_demo");
    const searchButton = screen.getByRole("button", { name: "Search threads" });
    expect(screen.queryByRole("searchbox", { name: "Filter threads by title" })).toBeNull();
    fireEvent.click(searchButton);
    const searchInput = screen.getByRole("searchbox", { name: "Filter threads by title" });
    expect(document.activeElement).toBe(searchInput);
    fireEvent.change(searchInput, { target: { value: "Pinned" } });
    expect(screen.getByRole("button", { name: "Pinned discussion" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project discussion" })).toBeNull();
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Filter threads by title" })).toBeNull();
    expect(document.activeElement).toBe(searchButton);
    expect(screen.getByRole("button", { name: "Project discussion" })).toBeTruthy();

    const chooseThreadListOption = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Thread list options" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    };
    await chooseThreadListOption("Archive");
    expect(screen.getByRole("button", { name: "Archived discussion" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Other archived discussion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Project discussion" })).toBeNull();
    await chooseThreadListOption("Show active threads");
    await chooseThreadListOption("Select");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Project discussion" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Work discussion" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive selected" }));
    await waitFor(() => expect(slot.experimental_threadRequestCalls).toEqual([
      { method: "requestArchive", threadIds: ["thr_section", "thr_demo"] },
    ]));
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Select Project discussion" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByRole("heading", { name: "Main site" })).toBeTruthy();
    expect(screen.queryByText("Other site")).toBeNull();
    expect(screen.queryByText("other.example.com")).toBeNull();
    expect(screen.queryByRole("button", { name: "Export configs" })).toBeNull();
    expect(screen.queryByText("local.txt")).toBeNull();
    expect(await screen.findByRole("button", { name: "outside-mapping.txt" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Choose .*folder/ })).toBeNull();
    expect(pickFolder).not.toHaveBeenCalled();
    expect(projectDirectory).toHaveBeenCalledWith(expect.objectContaining({ path: "/workspace/main" }));
    const localRoot = within(screen.getByRole("region", { name: "Local files" }));
    expect(document.activeElement).toBe(localRoot.getByRole("group", { name: "Local file tree" }));
    const unmappedRows = ["src", "outside-mapping.txt"].map((name) =>
      localRoot.getByRole("button", { name }).closest("li")!,
    );
    openFileSettings();
    const disconnectProject = await screen.findByRole("button", { name: "Disconnect" });
    for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(true);
    fireEvent.click(disconnectProject);
    await screen.findByRole("button", { name: "Connect server" });
    for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Connect server" }));
    await waitFor(() => {
      for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(true);
    });
    showMode("Server");
    const serverRoot = within(screen.getByRole("region", { name: "Server files" }));
    await serverRoot.findByRole("button", { name: "docs" });
    expect(serverRoot.getAllByRole("listitem").slice(1).map((item) => item.textContent)).toEqual([
      expect.stringContaining("docs"),
      expect.stringContaining("other"),
      expect.stringContaining("a-before-folders.txt"),
    ]);
    expect(serverRoot.getByRole("button", { name: "other" }).closest("li")?.classList.contains("bg-orange-500/5")).toBe(true);
    fireEvent.click(serverRoot.getByRole("button", { name: "Edit path" }));
    const serverPicker = within(await screen.findByRole("dialog", { name: "Go to server folder" }));
    fireEvent.click(await serverPicker.findByRole("button", { name: "docs" }));
    fireEvent.click(serverPicker.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Go to server folder" })).toBeNull());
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

    showMode("Local");
    const local = within(screen.getByRole("region", { name: "Local files" }));
    const server = within(screen.getByRole("region", { name: "Server files" }));
    expect(await local.findByRole("button", { name: "remote.txt" })).toBeTruthy();
    const localNavigation = within(local.getByRole("navigation", { name: "Local path" }));
    expect(localNavigation.getByRole("button", { name: "site" }).getAttribute("aria-current")).toBe("location");
    expect(local.queryByRole("button", { name: "outside-mapping.txt" })).toBeNull();
    fireEvent.click(localNavigation.getByRole("button", { name: "Go to parent folder" }));
    await waitFor(() => expect(localNavigation.getByRole("button", { name: "src" }).getAttribute("aria-current")).toBe("location"));
    fireEvent.click(localNavigation.getByRole("button", { name: "Local root" }));
    expect(await local.findByRole("button", { name: "outside-mapping.txt" })).toBeTruthy();
    expect(localNavigation.getByRole("button", { name: "Local root" }).getAttribute("aria-current")).toBe("location");
    expect((screen.getByRole("combobox", { name: "Folder mapping" }) as HTMLSelectElement).selectedOptions[0].textContent).toBe("Website");
    const unmappedLocalRow = local.getByRole("button", { name: "outside-mapping.txt" }).closest("li")!;
    expect(unmappedLocalRow.hasAttribute("data-mapped")).toBe(false);
    expect(unmappedLocalRow.classList.contains("bg-orange-500/5")).toBe(true);
    const localTree = local.getByRole("group", { name: "Local file tree" });
    const serverTree = server.getByRole("group", { name: "Server file tree" });
    fireEvent.click(serverTree);
    expect(document.activeElement).toBe(serverTree);
    fireEvent.keyDown(serverTree, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(localTree);
    fireEvent.keyDown(localTree, { key: "ArrowDown" });
    const srcRow = local.getByRole("button", { name: "src" }).closest("li")!;
    expect(srcRow.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "ArrowRight" });
    const siteRow = (await local.findByRole("button", { name: "site" })).closest("li")!;
    fireEvent.keyDown(localTree, { key: "ArrowRight" });
    expect(siteRow.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "ArrowRight" });
    await local.findByRole("button", { name: "remote.txt" });
    fireEvent.keyDown(localTree, { key: "ArrowRight" });
    expect(local.getByRole("button", { name: "cache" }).closest("li")?.getAttribute("data-selected")).toBe("true");
    fireEvent.keyDown(localTree, { key: "ArrowLeft" });
    expect(siteRow.dataset.selected).toBe("true");
    const localCache = local.getByRole("button", { name: "cache" }).closest("li")!;
    const localSub = local.getByRole("button", { name: "sub" }).closest("li")!;
    fireEvent.keyDown(localTree, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(localTree, { key: "ArrowDown", shiftKey: true });
    expect([siteRow, localCache, localSub].map((row) => row.dataset.selected)).toEqual(["true", "true", "true"]);
    fireEvent.keyDown(localTree, { key: "ArrowUp", shiftKey: true });
    expect(localSub.dataset.selected).toBeUndefined();
    fireEvent.keyDown(localTree, { key: "ArrowLeft", shiftKey: true });
    expect(siteRow.dataset.selected).toBe("true");
    expect(localCache.dataset.selected).toBeUndefined();
    fireEvent.keyDown(localTree, { key: "Tab" });
    expect(document.activeElement).toBe(serverTree);
    const serverCache = server.getByRole("button", { name: "cache" }).closest("li")!;
    const serverSubRow = server.getByRole("button", { name: "sub" }).closest("li")!;
    const serverDraft = server.getByTitle("Edit draft.txt").closest("li")!;
    fireEvent.keyDown(serverTree, { key: "ArrowDown" });
    fireEvent.keyDown(serverTree, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(serverTree, { key: "ArrowDown", shiftKey: true });
    expect([serverCache, serverSubRow, serverDraft].map((row) => row.dataset.selected)).toEqual(["true", "true", "true"]);
    fireEvent.keyDown(serverTree, { key: "ArrowUp" });
    expect([serverCache, serverSubRow, serverDraft].map((row) => row.dataset.selected)).toEqual([undefined, "true", undefined]);
    for (const key of "ВКФ") fireEvent.keyDown(serverTree, { key });
    expect(server.getByRole("textbox", { name: "Search by name" })).toHaveProperty("value", "ВКФ");
    expect(serverDraft.querySelector("mark")?.textContent).toBe("dra");
    expect(serverDraft.dataset.selected).toBe("true");
    expect(server.getByRole("button", { name: "cache" })).toBeTruthy();
    fireEvent.keyDown(serverTree, { key: "ArrowRight" });
    expect(serverDraft.querySelector("mark")).toBeNull();
    expect(server.queryByRole("textbox", { name: "Search by name" })).toBeNull();
    expect(server.getByRole("button", { name: "remote.txt" }).closest("li")?.dataset.selected).toBe("true");
    fireEvent.keyDown(serverTree, { key: "Tab" });
    expect(document.activeElement).toBe(localTree);

    for (const key of "куьщеу.txt") fireEvent.keyDown(localTree, { key });
    const layoutMatch = local.getByRole("button", { name: "remote.txt" });
    expect(layoutMatch.querySelector("mark")?.textContent).toBe("remote.txt");
    expect(layoutMatch.closest("li")?.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "Escape" });
    fireEvent.click(siteRow);
    for (const key of ".TXT") fireEvent.keyDown(localTree, { key });
    expect(document.activeElement).toBe(localTree);
    const localSearch = local.getByRole("textbox", { name: "Search by name" });
    expect(localSearch).toHaveProperty("value", ".TXT");
    expect(local.getByRole("button", { name: "src" })).toBeTruthy();
    expect(local.getByRole("button", { name: "site" })).toBeTruthy();
    const localDraft = local.getByRole("button", { name: "draft.txt" });
    expect(localDraft.querySelector("mark")?.textContent).toBe(".txt");
    expect(local.getByText("3 matches")).toBeTruthy();
    expect(localDraft.closest("li")?.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "ArrowDown" });
    expect(local.getByRole("button", { name: "remote.txt" }).closest("li")?.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "ArrowUp" });
    fireEvent.keyDown(localTree, { key: "ArrowUp" });
    expect(unmappedLocalRow.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "Backspace" });
    expect(localSearch).toHaveProperty("value", ".TX");
    fireEvent.change(localSearch, { target: { value: "[missing]" } });
    expect(local.getByText("0 matches")).toBeTruthy();
    expect(localDraft.querySelector("mark")).toBeNull();
    expect(localDraft.isConnected).toBe(true);
    fireEvent.keyDown(localTree, { key: "Escape" });
    expect(local.queryByRole("textbox", { name: "Search by name" })).toBeNull();
    fireEvent.click(localCache);
    fireEvent.keyDown(localTree, { key: "s" });
    expect(localSub.dataset.selected).toBe("true");
    fireEvent.click(localCache);
    fireEvent.keyDown(localTree, { key: "ArrowUp" });
    expect(siteRow.dataset.selected).toBe("true");
    fireEvent.click(localCache);
    fireEvent.keyDown(localTree, { key: "ArrowDown" });
    expect(localSub.dataset.selected).toBe("true");
    fireEvent.keyDown(localTree, { key: "Escape" });
    for (const key of "draft") fireEvent.keyDown(localTree, { key });
    fireEvent.keyDown(localTree, { key: "ArrowLeft" });
    expect(local.queryByRole("textbox", { name: "Search by name" })).toBeNull();
    expect(siteRow.dataset.selected).toBe("true");
    for (const key of "sub") fireEvent.keyDown(localTree, { key });
    fireEvent.keyDown(localTree, { key: "Enter" });
    expect(local.queryByRole("textbox", { name: "Search by name" })).toBeNull();
    expect(local.getByRole("button", { name: "Collapse sub" })).toBeTruthy();
    fireEvent.keyDown(localTree, { key: "Enter" });
    fireEvent.click(local.getByRole("button", { name: "Search by name" }));
    expect(document.activeElement).toBe(local.getByRole("textbox", { name: "Search by name" }));
    fireEvent.keyDown(local.getByRole("textbox", { name: "Search by name" }), { key: "Tab" });
    expect(document.activeElement).toBe(serverTree);
    fireEvent.click(local.getByRole("button", { name: "Search by name" }));
    fireEvent.click(local.getByRole("button", { name: "Clear search" }));
    expect(document.activeElement).toBe(localTree);
    const localFileRow = (await local.findByRole("button", { name: "remote.txt" })).closest("li")!;
    expect(localFileRow.getAttribute("data-mapped")).toBe("true");
    expect(localFileRow.classList.contains("bg-orange-500/5")).toBe(false);
    expect(await within(localFileRow).findByRole("img", { name: "Same size" })).toBeTruthy();
    expect(readProjectFile).not.toHaveBeenCalledWith(expect.objectContaining({ path: mappedFilePath }));
    projectFiles.set(mappedFilePath, "from local!!");
    const backgroundSyncButton = screen.getByRole("button", { name: "Background sync" });
    expect(backgroundSyncButton.getAttribute("aria-pressed")).toBe("false");
    fireEvent(window, new Event("focus"));
    expect(within(localFileRow).getByRole("img", { name: "Same size" })).toBeTruthy();
    fireEvent.click(backgroundSyncButton);
    expect(backgroundSyncButton.getAttribute("aria-pressed")).toBe("true");
    expect((await within(localFileRow).findByRole("img", { name: "Different" })).classList.contains("bg-amber-400")).toBe(true);
    fireEvent.click(backgroundSyncButton);
    expect(backgroundSyncButton.getAttribute("aria-pressed")).toBe("false");
    const serverFileRow = server.getByTitle("Edit remote.txt").closest("li")!;
    expect(await within(serverFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    expect(serverFileRow.getAttribute("data-mapped")).toBe("true");
    expect(serverFileRow.classList.contains("bg-orange-500/5")).toBe(false);
    remoteSize = 12;
    fireEvent.click(within(localFileRow).getByRole("button", { name: "Check status for remote.txt" }));
    expect(await within(localFileRow).findByRole("img", { name: "Same size" })).toBeTruthy();
    remoteSize = 11;
    fireEvent.click(within(localFileRow).getByRole("button", { name: "Check status for remote.txt" }));
    expect(await within(localFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    const excludedLocal = local.getByRole("button", { name: "draft.txt" }).closest("li")!;
    const excludedServer = server.getByTitle("Edit draft.txt").closest("li")!;
    for (const row of [excludedLocal, excludedServer]) {
      await waitFor(() => expect(row.classList.contains("bg-violet-500/10")).toBe(true));
      expect(within(row).queryByRole("img")).toBeNull();
    }
    const localSubForRefresh = local.getByRole("button", { name: "sub" }).closest("li")!;
    fireEvent.click(localFileRow);
    fireEvent.click(localSubForRefresh, { ctrlKey: true });
    fireEvent.click(excludedLocal, { ctrlKey: true });
    serverDirectoryReads.length = 0;
    remoteSize = 12;
    fireEvent.keyDown(localTree, { key: "Control", code: "ControlRight", ctrlKey: true });
    fireEvent.keyDown(localTree, { key: "c", code: "KeyC", ctrlKey: true });
    fireEvent.keyUp(localTree, { key: "Control", code: "ControlRight" });
    expect(within(localFileRow).getByRole("img", { name: "Different" })).toBeTruthy();
    fireEvent.keyDown(localTree, { key: "Control", code: "ControlRight", ctrlKey: true });
    fireEvent.keyUp(localTree, { key: "Control", code: "ControlRight" });
    expect(await within(localFileRow).findByRole("img", { name: "Same size" })).toBeTruthy();
    expect(within(localSubForRefresh).getByRole("img", { name: "Different" })).toBeTruthy();
    expect(within(excludedLocal).queryByRole("img")).toBeNull();
    expect(serverDirectoryReads.filter((path) => path === "docs")).toHaveLength(1);
    expect(serverDirectoryReads).toContain("docs/sub");

    fireEvent.click(serverFileRow);
    fireEvent.click(serverSubRow, { ctrlKey: true });
    serverDirectoryReads.length = 0;
    remoteSize = 11;
    fireEvent.contextMenu(serverFileRow);
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh comparison status" }));
    expect(await within(serverFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    expect(serverSubRow.dataset.selected).toBe("true");
    expect(serverDirectoryReads).toContain("docs/sub");

    serverDirectoryReads.length = 0;
    fireEvent.click(within(localFileRow).getByRole("button", { name: "Refresh selected statuses" }));
    await waitFor(() => expect(serverDirectoryReads).toContain("docs/sub"));
    expect(await within(localFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    const cacheRow = server.getByRole("button", { name: "cache" }).closest("li")!;
    expect(await within(cacheRow).findByRole("img", { name: "Unverified" })).toBeTruthy();
    fireEvent.click(within(cacheRow).getByRole("button", { name: "Check status for cache" }));
    expect(await within(cacheRow).findByRole("img", { name: "Same size" })).toBeTruthy();
    fireEvent.click(server.getByRole("button", { name: "Expand cache" }));
    const excludedChild = (await server.findByTitle("Edit build.log")).closest("li")!;
    await waitFor(() => expect(excludedChild.classList.contains("bg-violet-500/10")).toBe(true));

    fireEvent.contextMenu(server.getByRole("button", { name: "cache" }));
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Exclude from comparison" }));
    const localCacheRow = local.getByRole("button", { name: "cache" }).closest("li")!;
    await waitFor(() => expect(localCacheRow.classList.contains("bg-violet-500/10")).toBe(true));
    expect(cacheRow.classList.contains("bg-violet-500/10")).toBe(true);
    expect(projectSettings.get("proj_main")).toMatchObject({
      mappings: [{ comparisonExcludes: ["draft.txt", "cache/build.log", "cache"] }],
    });
    projectDirectory.mockClear();
    serverDirectoryReads.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await screen.findByRole("button", { name: "Check all" });
    expect(serverDirectoryReads).toContain("docs");
    expect(serverDirectoryReads).not.toContain("docs/cache");
    expect(projectDirectory).not.toHaveBeenCalledWith({ path: "/workspace/main/src/site/cache" });

    fireEvent.contextMenu(server.getByRole("button", { name: "cache" }));
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(cacheRow.classList.contains("bg-violet-500/10")).toBe(false));
    expect(excludedChild.classList.contains("bg-violet-500/10")).toBe(true);

    fireEvent.contextMenu(local.getByRole("button", { name: "draft.txt" }));
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(false));

    const mappedFolder = local.getByRole("button", { name: "site" });
    fireEvent.contextMenu(mappedFolder);
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Exclude from comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(true));
    expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(true);

    fireEvent.contextMenu(local.getByRole("button", { name: "draft.txt" }));
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(excludedLocal.classList.contains("bg-violet-500/10")).toBe(false));
    expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(true);
    expect(await within(excludedLocal).findByRole("img", { name: "Same size" })).toBeTruthy();
    expect(projectSettings.get("proj_main")).toMatchObject({
      mappings: [{ comparisonExcludes: ["cache/build.log", ""], comparisonIncludes: ["draft.txt"] }],
    });

    fireEvent.contextMenu(mappedFolder);
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Include in comparison" }));
    await waitFor(() => expect(mappedFolder.closest("li")?.classList.contains("bg-violet-500/10")).toBe(false));
    await goToFolder(local, "local", "/workspace/main/src/site");
    await local.findByRole("button", { name: "remote.txt" });
    expect(await within(serverFileRow).findByRole("img", { name: "Different" })).toBeTruthy();
    expect(local.getByRole("button", { name: "Local root" })).toBeTruthy();
    expect(local.queryByText("outside-mapping.txt")).toBeNull();
    expect(projectDirectory).toHaveBeenCalledWith({ path: "/workspace/main/src" });
    expect(projectDirectory).toHaveBeenCalledWith({ path: "/workspace/main/src/site" });
    showMode("Local");
    fireEvent.doubleClick(local.getByRole("button", { name: "remote.txt" }));
    const toolbar = within(await screen.findByRole("tabpanel", { name: "src/site/remote.txt" }));
    expect(toolbar.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toolbar.getByRole("button", { name: "Differences" }));
    const diff = await screen.findByTestId("bb-diff");
    expect(diff.getAttribute("data-view")).toBe("split");
    expect(diff.textContent).toContain("-from local!!");
    expect(diff.textContent).toContain("+from server");
    fireEvent.click(toolbar.getByRole("button", { name: "Local" }));
    expect((await screen.findByLabelText("Edit local src/site/remote.txt")).textContent).toContain("from local!!");
    const localEditor = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
    act(() => localEditor.dispatch({ changes: { from: 0, to: localEditor.state.doc.length, insert: "edited locally" } }));
    fireEvent.keyDown(localEditor.contentDOM, { key: "s", ctrlKey: true });
    await waitFor(() => expect(projectFiles.get(mappedFilePath)).toBe("edited locally"));

    fireEvent.click(toolbar.getByRole("button", { name: "Upload to server" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace file" }));
    await waitFor(() => expect(fetchTransfer).toHaveBeenCalledWith(
      expect.stringMatching(/\/upload\?mount=prod&path=docs%2Fremote\.txt&offset=\d+&staging=.*&final=true&commit=true/),
      expect.objectContaining({ method: "POST" }),
    ));
    await waitFor(() => expect(toolbar.getByRole("button", { name: "Download to local" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(toolbar.getByRole("button", { name: "Download to local" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace file" }));
    await waitFor(() => expect(projectFiles.get(mappedFilePath), toolbar.queryByRole("alert")?.textContent ?? undefined).toBe("from server"));
    expect(writeProjectFile).toHaveBeenLastCalledWith(expect.objectContaining({
      hostId: "host_main", rootPath: "/workspace/main", path: mappedFilePath,
      expectedSha256: createHash("sha256").update("edited locally").digest("hex"),
    }));

    fireEvent.click(toolbar.getByRole("button", { name: "Server" }));
    expect((await screen.findByLabelText("Edit server src/site/remote.txt")).textContent).toContain("from server");
    const browser = within(screen.getByRole("group", { name: "File browser" }));
    expect(browser.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")).toBe("true");
    const serverEditor = EditorView.findFromDOM(toolbar.getByLabelText("Edit server src/site/remote.txt"))!;
    act(() => serverEditor.dispatch({ changes: { from: 0, to: serverEditor.state.doc.length, insert: "server update" } }));
    fireEvent.keyDown(serverEditor.contentDOM, { key: "f", ctrlKey: true });
    expect(toolbar.getByRole("textbox", { name: "Find" })).toBeTruthy();

    fireEvent.click(browser.getByRole("button", { name: "Local" }));
    fireEvent.doubleClick(local.getByRole("button", { name: "draft.txt" }));
    const tabs = within(screen.getByRole("tablist", { name: "Open files" }));
    expect(tabs.getAllByRole("tab")).toHaveLength(2);
    fireEvent.click(tabs.getByRole("tab", { name: /^remote.txt/ }));
    expect(browser.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")).toBe("true");
    expect(serverEditor.state.doc.toString()).toBe("server update");
    fireEvent.keyDown(serverEditor.contentDOM, { key: "s", ctrlKey: true });
    let confirmation = within(await screen.findByRole("dialog", { name: "Save changes to the server?" }));
    expect(writeServer).not.toHaveBeenCalled();
    fireEvent.click(confirmation.getByRole("button", { name: "Cancel" }));
    expect(writeServer).not.toHaveBeenCalled();
    fireEvent.keyDown(serverEditor.contentDOM, { key: "s", ctrlKey: true });
    confirmation = within(await screen.findByRole("dialog", { name: "Save changes to the server?" }));
    fireEvent.click(confirmation.getByRole("button", { name: "Save to server" }));
    await waitFor(() => expect(writeServer).toHaveBeenCalledWith({ mount: "prod", path: "docs/remote.txt", content: "server update" }));
    await waitFor(() => expect(toolbar.getByRole<HTMLButtonElement>("button", { name: "Save server file" }).disabled).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Close draft.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Close remote.txt" }));
    await waitFor(() => {
      const synced = local.getByRole("button", { name: "remote.txt" }).closest("li")!;
      expect(within(synced).getByRole("img", { name: "Same size" }).classList.contains("bg-emerald-500")).toBe(true);
    });
    showMode("Server");
    fireEvent.doubleClick(server.getByTitle("Edit remote.txt"));
    expect(await screen.findByRole("tabpanel", { name: "src/site/remote.txt" })).toBeTruthy();
    expect(fetchTransfer.mock.calls.some(([url]) => url.includes("fingerprint=true"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close remote.txt" }));
    showMode("Local");
    const localRemote = local.getByRole("button", { name: "remote.txt" }).closest("li")!;
    if (localRemote.dataset.selected !== "true") fireEvent.click(localRemote);
    fireEvent.click(local.getByRole("button", { name: "draft.txt" }), { ctrlKey: true });
    fireEvent.contextMenu(local.getByRole("button", { name: "remote.txt" }));
    const downloads = writeProjectFile.mock.calls.length;
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download from server" }));
    const downloadSelection = within(await screen.findByRole("dialog", { name: "Download from server?" }));
    expect(writeProjectFile.mock.calls).toHaveLength(downloads);
    fireEvent.click(downloadSelection.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(writeProjectFile.mock.calls).toHaveLength(downloads + 2));
    expect(projectFiles.get("/workspace/main/src/site/draft.txt")).toBe("from server");

    fireEvent.contextMenu(local.getByRole("button", { name: "remote.txt" }));
    await openDeployment();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Upload to server" }));
    const uploadSelection = within(await screen.findByRole("dialog", { name: "Replace server files?" }));
    expect(uploadSelection.getByText("prod:/docs/remote.txt")).toBeTruthy();
    expect(uploadSelection.getByText("prod:/docs/draft.txt")).toBeTruthy();
    fireEvent.click(uploadSelection.getByRole("button", { name: "Cancel" }));

    fireEvent.click(local.getByRole("button", { name: "Choose local path" }));
    const localPicker = within(await screen.findByRole("dialog", { name: "Go to local folder" }));
    fireEvent.click(await localPicker.findByRole("button", { name: "Expand site" }));
    fireEvent.click(await localPicker.findByRole("button", { name: "sub" }));
    fireEvent.click(localPicker.getByRole("button", { name: "Go" }));
    expect(await local.findByText("Empty folder")).toBeTruthy();
    expect(server.getByTitle("Edit remote.txt")).toBeTruthy();
    expect(server.queryByTitle("Edit server-only.txt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await screen.findByRole("button", { name: "Check all" });
    fireEvent.click(server.getByRole("button", { name: "Expand sub" }));
    const missingFile = (await server.findByTitle("Edit server-only.txt")).closest("li")!;
    await waitFor(() => {
      expect(within(missingFile).getByRole("img", { name: "Server only" }).classList.contains("bg-red-500")).toBe(true);
    });
    showMode("Server");
    await goToFolder(server, "server", "docs/sub");
    await server.findByTitle("Edit server-only.txt");
    fireEvent.click(serverTree);
    fireEvent.keyDown(serverTree, { key: "ArrowDown" });
    fireEvent.keyDown(serverTree, { key: "ArrowLeft" });
    const serverSub = await server.findByRole("button", { name: "sub" });
    await waitFor(() => expect(serverSub.closest("li")?.getAttribute("data-selected")).toBe("true"));
    await goToFolder(server, "server", "docs/sub");
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(document.activeElement).toBe(serverTree);
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    fireEvent.click(await screen.findByRole("button", { name: "Project discussion" }));
    expect(screen.queryByRole("button", { name: "Edit server" })).toBeNull();
    expect((await screen.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("thr_demo");

    // Opening the workspace from the navigation rail sends an empty subPath
    // after the previous workspace has unmounted.
    slot.lifecycle.unmount();
    slot = renderSlot(app.navPanels[0]!, { subPath: "" }, options);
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
    expect(threadPanel.getByRole("button", { name: "New thread in Threads" })).toBeTruthy();
    expect(threadPanel.getByRole("button", { name: "Section actions for Threads" })).toBeTruthy();
    fireEvent.click(await threadPanel.findByRole("button", { name: "New thread in Work" }));
    expect(threadPanel.getByText("New thread in Work")).toBeTruthy();
    fireEvent.change(threadPanel.getByTestId("bb-new-thread-composer-input"), { target: { value: "Inspect the project" } });
    fireEvent.click(threadPanel.getByRole("button", { name: "Start thread" }));
    expect(spawnThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: "proj_main",
      sectionId: "sec_work",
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
    expect(await screen.findByTitle("Edit server-only.txt")).toBeTruthy();
    openFileSettings();
    const serverSettings = within(screen.getByRole("group", { name: "Server file settings" }));
    const connection = within(serverSettings.getByRole("group", { name: "Connection" }));
    expect(connection.getByRole("button", { name: "Edit server" })).toBeTruthy();
    expect(connection.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    const mappingSettings = within(serverSettings.getByRole("group", { name: "Mappings" }));
    expect(mappingSettings.getByRole("combobox", { name: "Folder mapping" })).toBeTruthy();
    expect(mappingSettings.getByRole("button", { name: "Add mapping" })).toBeTruthy();
    expect(mappingSettings.getByRole("button", { name: "Edit mapping" })).toBeTruthy();

    fireEvent.click(connection.getByRole("button", { name: "Add server" }));
    const serverForm = within(await screen.findByRole("dialog", { name: "Add server" }));
    const protocol = serverForm.getByLabelText("Protocol");
    const authentication = serverForm.getByLabelText("Authentication");
    fireEvent.change(authentication, { target: { value: "key" } });
    expect(serverForm.getByLabelText("Key path")).toBeTruthy();
    expect(serverForm.getByLabelText("Passphrase")).toBeTruthy();
    fireEvent.change(protocol, { target: { value: "ftp" } });
    expect(serverForm.getByRole<HTMLInputElement>("spinbutton", { name: "Port" }).value).toBe("21");
    expect(serverForm.getByLabelText("Password")).toBeTruthy();
    expect(serverForm.queryByLabelText("Key path")).toBeNull();
    fireEvent.click(serverForm.getByRole("button", { name: "Cancel" }));

    const originalWorkspace = projectSettings.get("proj_main");
    const savedServers = connection.getByRole("combobox", { name: "Add saved server" });
    fireEvent.change(savedServers, { target: { value: "unrelated" } });
    const activeServer = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Active project server" });
    expect(activeServer.value).toBe("unrelated");
    expect(mappingSettings.queryByRole("combobox", { name: "Folder mapping" })).toBeNull();
    expect(projectSettings.get("proj_main")).toMatchObject({ mount: "unrelated", otherServers: [originalWorkspace] });
    fireEvent.change(activeServer, { target: { value: "prod" } });
    await waitFor(() => expect(activeServer.value).toBe("prod"));
    expect(mappingSettings.getByRole("combobox", { name: "Folder mapping" })).toBeTruthy();
    expect(await screen.findByTitle("Edit server-only.txt")).toBeTruthy();


    expect(screen.queryByRole("navigation", { name: "Open projects" })).toBeNull();
    const sidebarSlot = renderSlot({ component: WorkspaceSidebar }, { subPath: "project/proj_main" }, options);
    const sidebar = within(screen.getByRole("navigation", { name: "Projects" }));
    fireEvent.click(await sidebar.findByRole("button", { name: "Other site" }));
    const otherThreadsPath = "project/proj_other/threads";
    expect(sidebarSlot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath } });

    projectSettings.set("proj_other", {
      mount: "prod",
      activeMapping: "other-mapping",
      mappings: [{ id: "other-mapping", name: "Other folder", remoteRoot: "other" }],
    });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Work" })).toBeNull();
    expect(screen.getByTestId("bb-new-thread-composer").getAttribute("data-default-project-id")).toBe("proj_other");
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_other" />);
    expect(await screen.findByRole("heading", { name: "Other site" })).toBeTruthy();
    const otherLocal = within(screen.getByRole("region", { name: "Local files" }));
    expect(await otherLocal.findByRole("button", { name: "other-project.txt" })).toBeTruthy();
    expect(otherLocal.queryByText("outside-mapping.txt")).toBeNull();
    expect(projectDirectory).toHaveBeenCalledWith(expect.objectContaining({ path: "C:\\workspace\\other" }));
    await goToFolder(screen, "server", "other");
    expect(await screen.findByText("other-only.txt")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Main site" })).toBeNull();
    expect(screen.queryByText("Project discussion")).toBeNull();
    expect(screen.queryByRole("option", { name: "Website" })).toBeNull();
    expect(screen.queryByText("remote.txt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    expect(screen.queryByText("Project discussion")).toBeNull();
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    sidebarSlot.lifecycle.rerender(<WorkspaceSidebar subPath={otherThreadsPath} />);
    expect(sidebar.getByRole("button", { name: "Other site" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(sidebar.getByRole("button", { name: "Main site" }));
    expect(sidebarSlot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main" } });
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByRole("option", { name: "Website" })).toBeTruthy();
    await within(screen.getByRole("region", { name: "Local files" })).findByText("Empty folder");
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Local file tree" }));
    sidebarSlot.lifecycle.rerender(<WorkspaceSidebar subPath="project/proj_main" />);
    fireEvent.click(sidebar.getByRole("button", { name: "Other site" }));
    expect(sidebarSlot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath } });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    sidebarSlot.lifecycle.unmount();
    slot.lifecycle.unmount();

    slot = renderSlot(app.navPanels[0]!, { subPath: "" }, options);
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Open projects" })).toBeNull();
    slot.lifecycle.unmount();
  });
});
