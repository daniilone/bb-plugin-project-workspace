// @vitest-environment jsdom
import { app, expandAllGroups, neverCalled, PROD_VIEW } from "./app-test-harness";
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
          return { name, path: child, kind: projectDirectories.has(child) ? "directory" as const : "file" as const };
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
      return url.includes("fingerprint=true")
        ? makeResponse.json({ size: 11, digest: createHash("sha256").update("from server").digest("hex") })
        : new makeResponse("from server");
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
    let connected = false;
    const options: NonNullable<Parameters<typeof renderSlot<{ subPath: string }, typeof rpcContract>>[2]> = {
        experimental_rpcContract: rpcContract,
        sdk: { projects: {
          list: async () => [
            { id: "proj_main", name: "Main site" },
            { id: "proj_other", name: "Other site" },
          ] as never,
          get: projectGet,
        }, environments: { list: async () => [] }, hosts: { directory: projectDirectory }, files: { read: readProjectFile, write: writeProjectFile }, threads: { spawn: spawnThread } },
        sidebarThreads: { threads: sidebarRows, sections: [{ id: "sec_work", name: "Work", createdAt: 0, updatedAt: 0 }] },
        threads: threadStates,
        threadActions: (thread) => [{
          key: "bb--core/rename", pluginId: "bb--core", group: "organize",
          action: { label: "Rename", icon: "Pencil", run: async () => { renameThread(thread.id); } },
        }],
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
          mounts_disconnect: () => {
            connected = false;
            return { disconnected: true };
          },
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
    vi.stubGlobal("File", NodeFile);
    projectSettings.set("proj_main", { mount: "prod", activeMapping: "", mappings: [] });
    let slot = renderSlot(app.navPanels[1]!, { subPath: "" }, options);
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
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter threads by title" }), { target: { value: "Pinned" } });
    expect(screen.getByRole("button", { name: "Pinned discussion" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project discussion" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter threads by title" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(screen.getByRole("button", { name: "Archived discussion" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Other archived discussion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Project discussion" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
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
    expect(pickFolder).toHaveBeenCalledTimes(1);
    expect(projectDirectory).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host_main", path: "/workspace/main" }));
    const localRoot = within(screen.getByRole("region", { name: "Local files" }));
    const unmappedRows = ["src", "outside-mapping.txt"].map((name) =>
      localRoot.getByRole("button", { name }).closest("li")!,
    );
    const disconnectProject = await screen.findByRole("button", { name: "Disconnect" });
    for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(true);
    fireEvent.click(disconnectProject);
    await screen.findByRole("button", { name: "Connect project SSH" });
    for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Connect project SSH" }));
    await waitFor(() => {
      for (const row of unmappedRows) expect(row.classList.contains("bg-orange-500/5")).toBe(true);
    });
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
    expect(local.getByRole("button", { name: "main" })).toBeTruthy();
    expect(local.queryByText("outside-mapping.txt")).toBeNull();
    expect(projectDirectory).toHaveBeenCalledWith({ hostId: "host_main", path: "/workspace/main/src" });
    expect(projectDirectory).toHaveBeenCalledWith({ hostId: "host_main", path: "/workspace/main/src/site" });
    fireEvent.click(local.getByRole("button", { name: "remote.txt" }));
    const diff = await screen.findByTestId("bb-diff");
    await waitFor(() => expect(fetchTransfer.mock.calls.filter(([url]) => url.includes("fingerprint=true"))).toHaveLength(2));
    expect(diff.getAttribute("data-view")).toBe("split");
    expect(diff.textContent).toContain("-from local!");
    expect(diff.textContent).toContain("+from server");
    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    expect((await screen.findByTestId("bb-source-code")).textContent).toContain("from local!");
    fireEvent.click(screen.getByRole("button", { name: "Edit local file" }));
    const localEditor = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
    act(() => localEditor.dispatch({ changes: { from: 0, to: localEditor.state.doc.length, insert: "edited locally" } }));
    fireEvent.click(screen.getByRole("button", { name: "Save local file" }));
    await waitFor(() => expect(projectFiles.get(mappedFilePath)).toBe("edited locally"));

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
    await waitFor(() => expect(projectFiles.get(mappedFilePath), toolbar.queryByRole("alert")?.textContent ?? undefined).toBe("from server"));
    expect(writeProjectFile).toHaveBeenLastCalledWith(expect.objectContaining({
      hostId: "host_main", rootPath: "/workspace/main", path: mappedFilePath,
      expectedSha256: createHash("sha256").update("edited locally").digest("hex"),
    }));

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
    const localRemote = local.getByRole("checkbox", { name: "remote.txt" });
    if (!(localRemote as HTMLInputElement).checked) fireEvent.click(localRemote);
    fireEvent.click(local.getByRole("button", { name: "draft.txt" }), { ctrlKey: true });
    fireEvent.contextMenu(local.getByRole("button", { name: "remote.txt" }));
    const downloads = writeProjectFile.mock.calls.length;
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download from server" }));
    const downloadSelection = within(await screen.findByRole("dialog", { name: "Download from server?" }));
    expect(writeProjectFile.mock.calls).toHaveLength(downloads);
    fireEvent.click(downloadSelection.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(writeProjectFile.mock.calls).toHaveLength(downloads + 2));
    expect(projectFiles.get("/workspace/main/src/site/draft.txt")).toBe("from server");

    fireEvent.contextMenu(local.getByRole("button", { name: "remote.txt" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Upload to server" }));
    const uploadSelection = within(await screen.findByRole("dialog", { name: "Replace server files?" }));
    expect(uploadSelection.getByText("prod:/docs/remote.txt")).toBeTruthy();
    expect(uploadSelection.getByText("prod:/docs/draft.txt")).toBeTruthy();
    fireEvent.click(uploadSelection.getByRole("button", { name: "Cancel" }));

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
    expect(await screen.findByTitle("Compare server-only.txt")).toBeTruthy();
    const sshConnection = screen.getByRole("button", { name: "SSH connection" });
    expect(sshConnection.parentElement?.contains(screen.getByRole("button", { name: "Add mapping" }))).toBe(true);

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
    expect(projectDirectory).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host_other", path: "C:\\workspace\\other" }));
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
    sidebarSlot.lifecycle.rerender(<WorkspaceSidebar subPath={otherThreadsPath} />);
    expect(sidebar.getByRole("button", { name: "Other site" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(sidebar.getByRole("button", { name: "Main site" }));
    expect(sidebarSlot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: "project/proj_main" } });
    slot.lifecycle.rerender(<WorkspacePage subPath="project/proj_main" />);
    expect(await screen.findByRole("option", { name: "Website" })).toBeTruthy();
    sidebarSlot.lifecycle.rerender(<WorkspaceSidebar subPath="project/proj_main" />);
    fireEvent.click(sidebar.getByRole("button", { name: "Other site" }));
    expect(sidebarSlot.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "workspace", options: { subPath: otherThreadsPath } });
    slot.lifecycle.rerender(<WorkspacePage subPath={otherThreadsPath} />);
    sidebarSlot.lifecycle.unmount();
    slot.lifecycle.unmount();

    slot = renderSlot(app.navPanels[1]!, { subPath: "" }, options);
    expect(await screen.findByRole("button", { name: "Other discussion" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Open projects" })).toBeNull();
    slot.lifecycle.unmount();
  });
});
