// @vitest-environment jsdom
import { neverCalled, PROD_VIEW } from "./app-test-harness";
import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type * as SdkApp from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import { workspaceGitContract, type GitAction, type GitFile } from "../lib/git-contract";
import { CompactViewportOverrideProvider } from "../components/ui/hooks/use-compact-viewport";
import { WorkspacePage } from "../components/workspace-page";

function MobileWorkspacePage({ subPath }: { subPath: string }) {
  return (
    <CompactViewportOverrideProvider isCompactViewport={true}>
      <WorkspacePage subPath={subPath} />
    </CompactViewportOverrideProvider>
  );
}

describe("Project Workspace mobile layout", () => {
  const source = { id: "source_main", hostId: "host_main", path: "/checkout/main", isDefault: true };

  function renderMobileWorkspace(subPath: string, gitAction?: (input: { action: GitAction }) => { exitCode: number; output: string }) {
    const files: GitFile[] = [
      { path: "src/app.ts", index: "M", working: ".", previousPath: null, untracked: false, conflict: false },
      { path: "src/utils.ts", index: ".", working: "M", previousPath: null, untracked: false, conflict: false },
    ];
    const contract = { ...rpcContract, ...workspaceGitContract };
    const slot = renderSlot<{ subPath: string }, typeof contract>({ component: MobileWorkspacePage }, { subPath }, {
      experimental_rpcContract: contract,
      sdk: {
        projects: {
          list: async () => [{ id: "proj_main", name: "Main site" }] as never,
          get: async () => ({ sources: [source] }) as Awaited<ReturnType<ReturnType<typeof SdkApp.useSdk>["projects"]["get"]>>,
        },
        environments: { list: async () => [] },
        files: {
          read: async ({ path }) => ({
            path,
            content: "export const ok = true;\n",
            contentEncoding: "utf8" as const,
            sizeBytes: 24,
            sha256: "abc",
          }),
          write: neverCalled,
        },
      },
      rpc: {
        configs_list: () => ({ configs: [{ ...PROD_VIEW, connected: false }] }),
        configs_save: neverCalled,
        configs_import: neverCalled,
        configs_export: neverCalled,
        secrets_set: neverCalled,
        settings_get: () => ({ sessionRememberSeconds: 600, enableTmux: false, confirmDelete: true }),
        mounts_connect: neverCalled,
        mounts_disconnect: neverCalled,
        mounts_test: neverCalled,
        fs_list: neverCalled,
        fs_index: neverCalled,
        fs_search: neverCalled,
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
        project_directory: ({ path = "" }) => ({
          directory: path ? `/checkout/main/${path}` : "/checkout/main",
          parent: null,
          roots: [],
          entries: path === ""
            ? [{ name: "README.md", path: "/checkout/main/README.md", kind: "file" as const, size: 24 }]
            : [],
        }),
        git_snapshot: () => ({
          initialized: true,
          branch: "main",
          head: "1234567890abcdef",
          upstream: "origin/main",
          ahead: 0,
          behind: 0,
          remotes: ["origin"],
          operation: null,
          files,
          fileCount: files.length,
        }),
        git_action: (input) => gitAction ? gitAction(input) : { exitCode: 0, output: "ok" },
        git_diff: ({ diff }) => ({
          patch: `diff --git a/${diff.path} b/${diff.path}\n--- a/${diff.path}\n+++ b/${diff.path}\n@@ -1 +1 @@\n-old\n+new\n`,
          truncated: false,
          fingerprint: null,
        }),
        project_index: neverCalled,
        project_search: neverCalled,
        project_watch_start: neverCalled,
        project_watch_stop: neverCalled,
        project_copy: neverCalled,
        git_tree: neverCalled,
        git_file_revision: neverCalled,
        git_detail: () => ({ text: "" }),
      },
    });
    return slot;
  }

  it("shows the file list first on mobile, switches to editor on file open, and hides empty transfer panels", async () => {
    const slot = renderMobileWorkspace("project/proj_main");
    try {
      const fileItem = await screen.findByText("README.md");
      expect(fileItem).toBeTruthy();

      const editorSection = screen.getByRole("region", { name: "File editor" });
      expect(editorSection.className).toContain("hidden");

      expect(screen.queryByText("Upload Status")).toBeNull();
      expect(screen.queryByText("Download Status")).toBeNull();

      fireEvent.click(fileItem);

      expect(await screen.findByRole("tab", { name: "README.md" })).toBeTruthy();
      expect(editorSection.className).not.toContain("hidden");

      const backToFiles = within(editorSection).getByRole("button", { name: "Files" });
      fireEvent.click(backToFiles);

      expect(editorSection.className).toContain("hidden");
      const openEditor = screen.getByRole("button", { name: "Editor" });
      fireEvent.click(openEditor);
      expect(editorSection.className).not.toContain("hidden");

      fireEvent.click(screen.getByRole("button", { name: "Close README.md" }));
      expect(editorSection.className).toContain("hidden");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides empty transfer panels in Git on mobile, allows committing, and navigates file diffs", async () => {
    const actions: GitAction[] = [];
    const slot = renderMobileWorkspace("project/proj_main/git", ({ action }) => {
      actions.push(action);
      return { exitCode: 0, output: "[main 1234567] Mobile commit" };
    });
    try {
      const messageBox = await screen.findByLabelText("Commit message");
      expect(screen.queryByText("Upload Status")).toBeNull();
      expect(screen.queryByText("Download Status")).toBeNull();
      expect(screen.queryByText("Select a changed file")).toBeNull();

      fireEvent.change(messageBox, { target: { value: "Mobile commit" } });
      fireEvent.click(screen.getByRole("button", { name: "Commit" }));

      expect(await screen.findByRole("status")).toBeTruthy();
      expect(actions).toContainEqual({ kind: "command", command: "commit", value: "Mobile commit" });

      const stagedRegion = screen.getByRole("region", { name: "Staged" });
      fireEvent.click(within(stagedRegion).getByTitle("src/app.ts"));

      const backButton = await screen.findByRole("button", { name: "Changes" });
      expect(await screen.findByTestId("bb-diff")).toBeTruthy();
      fireEvent.click(backButton);

      expect(screen.queryByTestId("bb-diff")).toBeNull();
      expect(screen.getByLabelText("Commit message")).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
