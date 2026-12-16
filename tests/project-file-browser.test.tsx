// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect, it, vi } from "vitest";
import { neverCalled } from "./app-test-harness";
import { LocalBrowser } from "../components/local-browser";
import { workspaceGitContract } from "../lib/git-contract";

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
      git_tree: () => [],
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
    expect(await browser.findByRole("button", { name: ".settings" })).toBeTruthy();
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
    expect(single.getByRole("menuitem", { name: "Git diff" })).toBeTruthy();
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
    expect(browser.getByText("2 selected")).toBeTruthy();
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { ctrlKey: true });
    expect(browser.getByText("1 selected")).toBeTruthy();
    fireEvent.click(browser.getByRole("button", { name: "aa.txt" }), { shiftKey: true });
    expect(browser.getByText("3 selected")).toBeTruthy();
    fireEvent.click(firstRow);
    expect(browser.getByText("1 selected")).toBeTruthy();
    expect(firstRow.getAttribute("data-selected")).toBe("true");
    fireEvent.click(browser.getByRole("button", { name: "c.txt" }), { shiftKey: true });
    const multi = await context("b.txt");
    expect(multi.queryByRole("menuitem", { name: "View / Edit" })).toBeNull();
    expect(multi.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(multi.getByRole("menuitem", { name: "Upload to server" })).toBeTruthy();
    expect(multi.getByRole("menuitem", { name: "Download from server" })).toBeTruthy();
    expect(multi.getByRole("menuitem", { name: "Stage changes" })).toBeTruthy();
    fireEvent.click(multi.getByRole("menuitem", { name: "Git diff" }));
    const gitDiff = await dialog("Git diff");
    const changedFile = await gitDiff.findByRole("combobox", { name: "Changed file" });
    expect(within(changedFile).getAllByRole("option").map((item) => item.textContent)).toEqual([
      "aa.txt (working)", "b.txt (working)", "c.txt (working)",
    ]);
    fireEvent.click(gitDiff.getByRole("button", { name: "Done" }));
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Stage changes" }));
    await waitFor(() => expect(gitAction).toHaveBeenCalledTimes(3));
    expect(gitAction).toHaveBeenCalledWith({ ...gitDestination, action: { kind: "stage", path: "b.txt", previousPath: null } });

    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Exclude from comparison" }));
    expect(track).toHaveBeenCalledWith(["aa.txt", "b.txt", "c.txt"], true);
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Upload to server" }));
    await waitFor(() => expect(upload).toHaveBeenCalledWith([
      expect.objectContaining({ path: "aa.txt" }), expect.objectContaining({ path: "b.txt" }), expect.objectContaining({ path: "c.txt" }),
    ], []));
    fireEvent.click((await context("b.txt")).getByRole("menuitem", { name: "Download from server" }));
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
    fireEvent.click(browser.getByRole("button", { name: "Copy" }));
    fireEvent.click((await destination("Copy", "copies")).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(3));
    expect(copy).toHaveBeenCalledWith({ ...gitDestination, from: "b.txt", to: "copies/b.txt" });
    expect(files.has("/project/b.txt")).toBe(true);
    fireEvent.click(browser.getByRole("button", { name: "Copy" }));
    fireEvent.click((await destination("Copy", "copies")).getByRole("button", { name: "Copy" }));
    expect((await browser.findByRole("alert")).textContent).toContain("already exists in the destination");
    expect(copy).toHaveBeenCalledTimes(3);

    fireEvent.click(browser.getByRole("button", { name: "Move" }));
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
