// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect, it, vi } from "vitest";
import { neverCalled, PROD_VIEW } from "./app-test-harness";
import { LocalBrowser } from "../components/local-browser";
import { RemoteBrowser } from "../components/remote-browser";
import { workspaceGitContract } from "../lib/git-contract";
import { rpcContract } from "../server";

it("uses the project selection for context actions, confirmed folder transfers, and drag and drop", async () => {
  const rootPath = "/project";
  const hostId = "host";
  const gitDestination = { projectId: "proj", sourceId: "source" };
  const directories = new Set([rootPath, rootPath + "/.config"]);
  const files = new Set([rootPath + "/.gitignore", rootPath + "/.config/.settings"]);
  const mkdir = vi.fn(async ({ path }: { path: string }) => {
    directories.add(path);
    return { ok: true as const };
  });
  const write = vi.fn(async ({ path }: { path: string }) => {
    files.add(path);
    return { outcome: "written" as const, sizeBytes: 0, sha256: "empty" };
  });
  const remove = vi.fn(async ({ path }: { path: string }) => {
    files.delete(path);
    return { ok: true as const };
  });
  const move = vi.fn(async ({ sourcePath, destinationPath }: { sourcePath: string; destinationPath: string }) => {
    files.delete(sourcePath);
    files.add(destinationPath);
    return { ok: true as const };
  });
  const download = vi.fn(async () => {});
  const upload = vi.fn(async () => {});
  const track = vi.fn();
  const gitAction = vi.fn(async () => ({ exitCode: 0, output: "" }));
  const copy = vi.fn(({ to }: { to: string }) => {
    files.add(rootPath + "/" + to);
    return { ok: true as const };
  });
  const slot = renderSlot<Record<string, never>, typeof workspaceGitContract>({ component: () => (
    <LocalBrowser
      projectId="proj"
      repository={{ hostId, rootPath }}
      gitDestination={gitDestination}
      relativePath=""
      remoteConnected
      mappings={[{ id: "mapping", name: "Website", localRoot: "", remoteRoot: "site" }]}
      refreshVersion={0}
      onDirectoryChange={() => {}}
      onUpload={upload}
      onDownload={download}
      onSetComparisonExcluded={track}
      onOpenFile={() => {}}
    />
  ) }, {}, {
    experimental_rpcContract: workspaceGitContract,
    rpc: {
      project_index: () => { throw new Error("unexpected project_index"); }, project_search: () => { throw new Error("unexpected project_search"); }, project_watch_start: () => { throw new Error("unexpected project_watch_start"); }, project_watch_stop: () => { throw new Error("unexpected project_watch_stop"); },
      project_directory: ({ path: relative }) => {
        const path = relative === "" ? rootPath : rootPath + "/" + relative;
        if (!directories.has(path)) throw new Error("ENOENT: " + path);
        return {
          directory: path,
          entries: [...directories, ...files].flatMap((entry) => {
            const index = entry.lastIndexOf("/");
            return entry.slice(0, index) === path
              ? [{ name: entry.slice(index + 1), kind: directories.has(entry) ? "directory" as const : "file" as const }]
              : [];
          }),
        };
      },
      project_copy: copy,
      git_tree: () => [{ path: ".config", status: "ignored" }, { path: "b.txt", status: "untracked" }],
      git_snapshot: () => ({
        initialized: true, branch: "main", head: null, upstream: null, ahead: 0, behind: 0, operation: null, remotes: [],
        fileCount: 4, files: ["aa.txt", "b.txt", "c.txt", "outside.txt"].map((path) => ({
          path, previousPath: null, conflict: false, untracked: false, index: ".", working: "M",
        })),
      }),
      git_action: gitAction,
      git_detail: neverCalled,
      git_diff: () => ({ patch: "", truncated: false, fingerprint: null }),
      git_file_revision: neverCalled,
    },
    sdk: {
      files: { mkdir, write, move, remove },
    },
  });
  try {
    const browser = within(screen.getByRole("region", { name: "Local files" }));
    expect(await browser.findByRole("button", { name: ".gitignore" })).toBeTruthy();
    fireEvent.click(browser.getByRole("button", { name: "Expand .config" }));
    expect((await browser.findByRole("button", { name: ".config" })).getAttribute("data-git-status")).toBe("ignored");
    await waitFor(() => {
      const ignoredFile = browser.getByRole("button", { name: ".settings" });
      expect(ignoredFile.hasAttribute("title")).toBe(false);
      expect(within(ignoredFile).getByText(".settings").classList.contains("text-orange-800")).toBe(true);
    });
    fireEvent.click(browser.getByRole("button", { name: "Collapse .config" }));
    const create = async (label: string, name: string) => {
      fireEvent.click(await browser.findByRole("button", { name: label }));
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: name } });
      fireEvent.click(dialog.getByRole("button", { name: "Create" }));
      expect(await browser.findByRole("button", { name })).toBeTruthy();
    };
    const row = (name: string) => browser.getByRole("button", { name }).closest("li")!;
    const context = async (name: string) => {
      fireEvent.contextMenu(row(name));
      return within(await screen.findByRole("menu"));
    };
    const submenu = async (menu: ReturnType<typeof within>, name: "Deployment" | "Git") => {
      const trigger = menu.getByRole("menuitem", { name });
      fireEvent.click(trigger);
      const menus = await screen.findAllByRole("menu");
      return within(menus[menus.length - 1]);
    };
    const dialog = async (name: string) => within(await screen.findByRole("dialog", { name }));
    const destination = async (mode: "Move" | "Copy", name: string) => {
      const picker = await dialog(mode + " to folder");
      fireEvent.click(await picker.findByRole("button", { name }));
      await waitFor(() => expect((picker.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(picker.getByRole("button", { name: "Continue" }));
      return dialog("Confirm " + mode.toLowerCase());
    };

    await create("New folder", "copies");
    await create("New folder", "moves");
    await create("New file", "a.txt");
    await create("New file", "b.txt");
    await create("New file", "c.txt");
    expect(mkdir).toHaveBeenCalledWith({ hostId, rootPath, path: "/project/copies", recursive: false });
    expect(write).toHaveBeenCalledWith({ hostId, rootPath, path: "/project/a.txt", content: "", expectedSha256: null });

    const single = await context("a.txt");
    expect(single.getByRole("menuitem", { name: "View / Edit" })).toBeTruthy();
    expect(single.queryByRole("menuitem", { name: "Git diff" })).toBeNull();
    expect(single.getByRole("menuitem", { name: "Deployment" })).toBeTruthy();
    expect(single.getByRole("menuitem", { name: "Git" })).toBeTruthy();
    const singleGit = await submenu(single, "Git");
    expect(singleGit.getByRole("menuitem", { name: "Git diff" })).toBeTruthy();
    fireEvent.click(single.getByRole("menuitem", { name: "Rename" }));
    const rename = await dialog("Rename");
    fireEvent.change(rename.getByRole("textbox", { name: "Name" }), { target: { value: "aa.txt" } });
    fireEvent.click(rename.getByRole("button", { name: "Rename" }));
    await browser.findByRole("button", { name: "aa.txt" });
    expect(move).toHaveBeenCalledWith({ hostId, rootPath, sourcePath: "/project/a.txt", destinationPath: "/project/aa.txt" });
    move.mockClear();

    const firstRow = browser.getByRole("button", { name: "aa.txt" }).closest("li")!;
    expect(within(firstRow).getByRole("checkbox", { name: "Select aa.txt" }).classList.contains("sr-only")).toBe(true);
    fireEvent.click(firstRow);
    expect(firstRow.getAttribute("data-selected")).toBe("true");
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { ctrlKey: true });
    const selectedNames = () => browser.queryAllByRole("checkbox", { checked: true }).map((item) => item.getAttribute("aria-label"));
    expect(selectedNames()).toEqual(["Select aa.txt", "Select c.txt"]);
    expect(browser.queryByText(/^[0-9]+ selected$/)).toBeNull();
    for (const name of ["Move", "Copy", "Upload to server"]) {
      expect(browser.queryByRole("button", { name })).toBeNull();
    }
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { ctrlKey: true });
    expect(selectedNames()).toEqual(["Select aa.txt"]);
    fireEvent.click(browser.getByRole("button", { name: "aa.txt" }), { shiftKey: true });
    expect(selectedNames()).toEqual(["Select aa.txt", "Select b.txt", "Select c.txt"]);
    fireEvent.click(firstRow);
    expect(selectedNames()).toEqual(["Select aa.txt"]);
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { shiftKey: true });
    const multi = await context("b.txt");
    expect(multi.queryByRole("menuitem", { name: "View / Edit" })).toBeNull();
    expect(multi.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(multi.queryByRole("menuitem", { name: "Upload to server" })).toBeNull();
    expect(multi.queryByRole("menuitem", { name: "Stage changes" })).toBeNull();
    const multiServer = await submenu(multi, "Deployment");
    expect(multiServer.getByRole("menuitem", { name: "Upload to server" })).toBeTruthy();
    expect(multiServer.getByRole("menuitem", { name: "Download from server" })).toBeTruthy();
    expect(multiServer.getByRole("menuitem", { name: "Exclude from comparison" })).toBeTruthy();
    expect(multiServer.queryByRole("menuitem", { name: "Include in comparison" })).toBeNull();
    const multiGit = await submenu(multi, "Git");
    expect(multiGit.getByRole("menuitem", { name: "Stage changes" })).toBeTruthy();
    fireEvent.click(multiGit.getByRole("menuitem", { name: "Git diff" }));
    const gitDiff = await dialog("Git diff");
    const changedFile = await gitDiff.findByRole("combobox", { name: "Changed file" });
    expect(within(changedFile).getAllByRole("option").map((item) => item.textContent)).toEqual([
      "aa.txt (working)", "b.txt (working)", "c.txt (working)",
    ]);
    fireEvent.click(gitDiff.getByRole("button", { name: "Done" }));
    fireEvent.click((await submenu(await context("b.txt"), "Git")).getByRole("menuitem", { name: "Stage changes" }));
    await waitFor(() => expect(gitAction).toHaveBeenCalledTimes(3));
    expect(gitAction).toHaveBeenCalledWith({ ...gitDestination, action: { kind: "stage", path: "b.txt", previousPath: null } });

    fireEvent.click((await submenu(await context(".config"), "Git")).getByRole("menuitem", { name: "Remove from .gitignore" }));
    await waitFor(() => expect(gitAction).toHaveBeenCalledWith({
      ...gitDestination, action: { kind: "set-ignore", path: ".config", directory: true, ignored: false },
    }));
    fireEvent.click((await submenu(await context("b.txt"), "Git")).getByRole("menuitem", { name: "Add to .gitignore" }));
    await waitFor(() => expect(gitAction).toHaveBeenCalledWith({
      ...gitDestination, action: { kind: "set-ignore", path: "b.txt", directory: false, ignored: true },
    }));
    fireEvent.click(browser.getByRole("button", { name: "aa.txt" }));
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { shiftKey: true });
    fireEvent.click((await submenu(await context("b.txt"), "Deployment")).getByRole("menuitem", { name: "Exclude from comparison" }));
    expect(track).toHaveBeenCalledWith(["aa.txt", "b.txt", "c.txt"], true);
    fireEvent.click((await submenu(await context("b.txt"), "Deployment")).getByRole("menuitem", { name: "Upload to server" }));
    await waitFor(() => expect(upload).toHaveBeenCalledWith([
      expect.objectContaining({ path: "aa.txt" }), expect.objectContaining({ path: "b.txt" }), expect.objectContaining({ path: "c.txt" }),
    ], []));
    fireEvent.click((await submenu(await context("b.txt"), "Deployment")).getByRole("menuitem", { name: "Download from server" }));
    const downloadConfirm = await dialog("Download from server?");
    expect(download).not.toHaveBeenCalled();
    fireEvent.click(downloadConfirm.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(download).toHaveBeenCalledWith([
      expect.objectContaining({ path: "aa.txt" }), expect.objectContaining({ path: "b.txt" }), expect.objectContaining({ path: "c.txt" }),
    ]));
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Copy" }));

    const copyConfirm = await destination("Copy", "copies");
    expect(copy).not.toHaveBeenCalled();
    fireEvent.click(copyConfirm.getByRole("button", { name: "Cancel" }));
    expect(copy).not.toHaveBeenCalled();
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Copy" }));
    fireEvent.click((await destination("Copy", "copies")).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(3));
    expect(copy).toHaveBeenCalledWith({ ...gitDestination, from: "b.txt", to: "copies/b.txt" });
    expect(files.has("/project/b.txt")).toBe(true);
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Copy" }));
    fireEvent.click((await destination("Copy", "copies")).getByRole("button", { name: "Copy" }));
    expect((await browser.findByRole("alert")).textContent).toContain("already exists in the destination");
    expect(copy).toHaveBeenCalledTimes(3);

    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Move" }));
    fireEvent.click((await destination("Move", "moves")).getByRole("button", { name: "Cancel" }));
    expect(move).not.toHaveBeenCalled();

    const dataTransfer = { effectAllowed: "none", dropEffect: "none", setData: vi.fn() };
    fireEvent.dragStart(row("b.txt"), { dataTransfer });
    fireEvent.dragOver(row("moves"), { dataTransfer });
    fireEvent.drop(row("moves"), { dataTransfer });
    const moveConfirm = await dialog("Confirm move");
    expect(moveConfirm.getByText(/Move 3 items/)).toBeTruthy();
    expect(move).not.toHaveBeenCalled();
    fireEvent.click(moveConfirm.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(move).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(browser.queryByRole("button", { name: "b.txt" })).toBeNull());
    expect(files.has("/project/moves/b.txt")).toBe(true);

    fireEvent.click(browser.getByRole("button", { name: "Expand moves" }));
    await browser.findByRole("button", { name: "b.txt" });
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Delete" }));
    expect(remove).not.toHaveBeenCalled();
    const deleteConfirm = await dialog("Delete selected items?");
    fireEvent.click(deleteConfirm.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith({ hostId, rootPath, path: "/project/moves/b.txt", recursive: false }));
  } finally {
    slot.lifecycle.unmount();
  }
});

it("opens files on double-click and toggles folders via arrow click or double-click", async () => {
  const rootPath = "/project";
  const hostId = "host";
  const gitDestination = { projectId: "proj", sourceId: "source" };
  const onOpenFile = vi.fn();
  const slot = renderSlot<Record<string, never>, typeof workspaceGitContract>({ component: () => (
    <LocalBrowser
      projectId="proj"
      repository={{ hostId, rootPath }}
      gitDestination={gitDestination}
      relativePath=""
      remoteConnected
      refreshVersion={0}
      onDirectoryChange={() => {}}
      onUpload={async () => {}}
      onOpenFile={onOpenFile}
    />
  ) }, {}, {
    experimental_rpcContract: workspaceGitContract,
    rpc: {
      project_index: () => { throw new Error("unexpected project_index"); }, project_search: () => { throw new Error("unexpected project_search"); }, project_watch_start: () => { throw new Error("unexpected project_watch_start"); }, project_watch_stop: () => { throw new Error("unexpected project_watch_stop"); },
      project_directory: ({ path: relative }) => {
        if (relative === "") {
          return {
            directory: rootPath,
            entries: [
              { name: "src", kind: "directory" as const },
              { name: "README.md", kind: "file" as const },
            ],
          };
        }
        if (relative === "src") {
          return {
            directory: rootPath + "/src",
            entries: [{ name: "index.ts", kind: "file" as const }],
          };
        }
        throw new Error("ENOENT: " + relative);
      },
      project_copy: neverCalled,
      git_tree: () => [],
      git_snapshot: neverCalled,
      git_action: neverCalled,
      git_detail: neverCalled,
      git_diff: neverCalled,
      git_file_revision: neverCalled,
    },
    sdk: { files: { mkdir: neverCalled, write: neverCalled, move: neverCalled, remove: neverCalled } },
  });
  try {
    const browser = within(screen.getByRole("region", { name: "Local files" }));
    const fileBtn = await browser.findByRole("button", { name: "README.md" });
    const folderBtn = browser.getByRole("button", { name: "src" });

    // Single-click on a file selects it without opening.
    fireEvent.click(fileBtn);
    expect(fileBtn.closest("li")?.getAttribute("data-selected")).toBe("true");
    expect(onOpenFile).not.toHaveBeenCalled();

    // Double-click on a file opens it.
    fireEvent.doubleClick(fileBtn);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ name: "README.md" }), "README.md");

    // Single-click on a folder name selects it without expanding.
    fireEvent.click(folderBtn);
    expect(folderBtn.closest("li")?.getAttribute("data-selected")).toBe("true");
    expect(browser.queryByRole("button", { name: "index.ts" })).toBeNull();

    // Double-click on a folder name expands it, and double-click again collapses it.
    fireEvent.doubleClick(folderBtn);
    expect(await browser.findByRole("button", { name: "index.ts" })).toBeTruthy();
    fireEvent.doubleClick(folderBtn);
    await waitFor(() => expect(browser.queryByRole("button", { name: "index.ts" })).toBeNull());

    // Clicking the arrow button expands and collapses the folder.
    fireEvent.click(browser.getByRole("button", { name: "Expand src" }));
    expect(await browser.findByRole("button", { name: "index.ts" })).toBeTruthy();
    fireEvent.click(browser.getByRole("button", { name: "Collapse src" }));
    await waitFor(() => expect(browser.queryByRole("button", { name: "index.ts" })).toBeNull());
  } finally {
    slot.lifecycle.unmount();
  }
});

it("blocks download and upload for excluded local files and skips excluded children in folder uploads", async () => {
  const rootPath = "/project";
  const hostId = "host";
  const gitDestination = { projectId: "proj", sourceId: "source" };
  const upload = vi.fn(async () => {});
  const download = vi.fn(async () => {});
  const slot = renderSlot<Record<string, never>, typeof workspaceGitContract>({ component: () => (
    <LocalBrowser
      projectId="proj"
      repository={{ hostId, rootPath }}
      gitDestination={gitDestination}
      relativePath=""
      mappings={[{ id: "map", name: "App", localRoot: "", remoteRoot: "app", comparisonExcludes: ["secret.env", "src/ignored.ts"] }]}
      remoteConnected
      refreshVersion={0}
      onDirectoryChange={() => {}}
      onUpload={upload}
      onDownload={download}
      onOpenFile={() => {}}
    />
  ) }, {}, {
    experimental_rpcContract: workspaceGitContract,
    rpc: {
      project_index: () => { throw new Error("unexpected project_index"); }, project_search: () => { throw new Error("unexpected project_search"); },
      project_watch_start: () => { throw new Error("unexpected project_watch_start"); },
      project_watch_stop: () => { throw new Error("unexpected project_watch_stop"); },
      project_directory: ({ path: relative }) => {
        if (relative === "") {
          return {
            directory: rootPath,
            entries: [
              { name: "src", kind: "directory" as const },
              { name: "secret.env", kind: "file" as const },
            ],
          };
        }
        if (relative === "src") {
          return {
            directory: rootPath + "/src",
            entries: [
              { name: "index.ts", kind: "file" as const },
              { name: "ignored.ts", kind: "file" as const },
            ],
          };
        }
        throw new Error("ENOENT: " + relative);
      },
      project_copy: neverCalled,
      git_tree: () => [],
      git_snapshot: neverCalled,
      git_action: neverCalled,
      git_detail: neverCalled,
      git_diff: neverCalled,
      git_file_revision: neverCalled,
    },
    sdk: { files: { mkdir: neverCalled, write: neverCalled, move: neverCalled, remove: neverCalled } },
  });
  try {
    const browser = within(screen.getByRole("region", { name: "Local files" }));
    const deploymentFor = async (name: string) => {
      const file = await browser.findByRole("button", { name });
      fireEvent.contextMenu(file.closest("li")!);
      const menu = within(await screen.findByRole("menu"));
      const deploymentTrigger = menu.getByRole("menuitem", { name: "Deployment" });
      fireEvent.pointerMove(deploymentTrigger);
      fireEvent.click(deploymentTrigger);
      await waitFor(() => expect(screen.getAllByRole("menu").length).toBeGreaterThan(1));
      return within(screen.getAllByRole("menu").at(-1)!);
    };
    const deployment = await deploymentFor("secret.env");
    expect(deployment.getByRole("menuitem", { name: "Download from server" }).getAttribute("aria-disabled")).toBe("true");
    expect(deployment.getByRole("menuitem", { name: "Upload to server" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(document.body, { key: "Escape" });

    // Uploading a non-excluded folder skips excluded children inside it.
    const uploadAction = (await deploymentFor("src")).getByRole("menuitem", { name: "Upload to server" });
    expect(uploadAction.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(uploadAction);
    await waitFor(() => expect(upload).toHaveBeenCalledWith([
      expect.objectContaining({ path: "src/index.ts" }),
    ], []));
  } finally {
    slot.lifecycle.unmount();
  }
});

it("uses mapped Download to local and Upload from local in server context menu and blocks excluded items", async () => {
  const onDownloadToLocal = vi.fn(async () => {});
  const onUploadFromLocal = vi.fn(async () => {});
  const slot = renderSlot<Record<string, never>, typeof rpcContract>({ component: () => (
    <RemoteBrowser
      projectId="proj"
      config={{ ...PROD_VIEW, connected: true, connectionState: "connected" }}
      initialPath="app"
      localDirectory={null}
      onLocalCopy={() => {}}
      onDownloadToLocal={onDownloadToLocal}
      onUploadFromLocal={onUploadFromLocal}
      mappings={[{ id: "map", name: "App", localRoot: "", remoteRoot: "app", comparisonExcludes: ["secret.env"] }]}
    />
  ) }, {}, {
    experimental_rpcContract: rpcContract,
    rpc: {
      fs_list: () => ({
        path: "app",
        truncated: false,
        entries: [
          { name: "index.ts", kind: "file" as const, size: 10, mtimeMs: 1000, mode: null },
          { name: "secret.env", kind: "file" as const, size: 10, mtimeMs: 1000, mode: null },
        ],
      }),
    } as never,
  });
  try {
    const openDeployment = async (name: string) => {
      const btn = await screen.findByRole("button", { name });
      fireEvent.contextMenu(btn.closest("li")!);
      const menu = within(await screen.findByRole("menu"));
      const trigger = menu.getByRole("menuitem", { name: "Deployment" });
      fireEvent.pointerMove(trigger);
      fireEvent.click(trigger);
      await waitFor(() => expect(screen.getAllByRole("menu").length).toBeGreaterThan(1));
      return within(screen.getAllByRole("menu").at(-1)!);
    };

    const mappedMenu = await openDeployment("index.ts");
    expect(mappedMenu.queryByRole("menuitem", { name: "Upload file" })).toBeNull();
    expect(mappedMenu.queryByRole("menuitem", { name: "Download file" })).toBeNull();
    expect(mappedMenu.queryByRole("menuitem", { name: "Copy to local folder" })).toBeNull();
    expect(mappedMenu.getByRole("menuitem", { name: "Download to local" }).getAttribute("aria-disabled")).not.toBe("true");
    expect(mappedMenu.getByRole("menuitem", { name: "Upload from local" }).getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(mappedMenu.getByRole("menuitem", { name: "Download to local" }));
    const confirm = within(await screen.findByRole("dialog", { name: "Download to local?" }));
    fireEvent.click(confirm.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(onDownloadToLocal).toHaveBeenCalledWith([
      expect.objectContaining({ path: "app/index.ts" }),
    ]));

    const uploadMenu = await openDeployment("index.ts");
    fireEvent.click(uploadMenu.getByRole("menuitem", { name: "Upload from local" }));
    await waitFor(() => expect(onUploadFromLocal).toHaveBeenCalledWith([
      expect.objectContaining({ path: "app/index.ts" }),
    ]));

    const excludedMenu = await openDeployment("secret.env");
    expect(excludedMenu.getByRole("menuitem", { name: "Download to local" }).getAttribute("aria-disabled")).toBe("true");
    expect(excludedMenu.getByRole("menuitem", { name: "Upload from local" }).getAttribute("aria-disabled")).toBe("true");
  } finally {
    slot.lifecycle.unmount();
  }
});
