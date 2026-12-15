// bb-plugin-project-workspace — frontend entry.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never bundled).
import type { ComponentType } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { LegacySshPage, WorkspacePage } from "./components/workspace-page";
import { WorkspaceSidebar } from "./components/workspace-sidebar";
import { WORKSPACE_PATH } from "./components/workspace-route";
import { RemoteFileEditor } from "./components/file-editor";
import { SshTerminal } from "./components/ssh-terminal";

// Floppy-disk glyph the BB host icon set lacks; registered so the editor can
// render `Icon name="Save"` (unknown names would fall back to the host's Zap).
const SaveGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
    <rect x="8.5" y="3.5" width="7" height="4.5" rx="1" />
    <rect x="6.5" y="11" width="11" height="9.5" rx="1.5" />
    <path d="M9.5 13.5h2" />
  </svg>
);

const DownloadGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M12 4v10m0 0 4-4m-4 4-4-4" />
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
  </svg>
);

const UploadGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M12 14V4m0 0 4 4m-4-4-4 4" />
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
  </svg>
);

const LinkOffGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="m18.84 12.25 1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="m5.17 11.75-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    <path d="M8 2v3" />
    <path d="M2 8h3" />
    <path d="M16 19v3" />
    <path d="M19 16h3" />
  </svg>
);

const ReplaceGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.74 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
  </svg>
);

const ReplaceAllGlyph: ComponentType<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.74 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
    <circle cx="12" cy="12" r="1.5" />
  </svg>
);

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: "Save", component: SaveGlyph });
  app.experimental_icons.register({ name: "Replace", component: ReplaceGlyph });
  app.experimental_icons.register({ name: "ReplaceAll", component: ReplaceAllGlyph });
  app.experimental_icons.register({ name: "Download", component: DownloadGlyph });
  app.experimental_icons.register({ name: "Upload", component: UploadGlyph });
  app.experimental_icons.register({ name: "LinkOff", component: LinkOffGlyph });

  // SSH connections page: mount list + remote file browser.
  app.slots.navPanel({
    id: "project-workspace-ssh",
    title: "SSH connections",
    icon: "Terminal",
    path: "mounts",
    component: LegacySshPage,
  });

  app.slots.navPanel({
    id: "project-workspace-projects",
    title: "Project Workspace",
    icon: "FolderOpen",
    path: WORKSPACE_PATH,
    component: WorkspacePage,
    experimental_sidebar: WorkspaceSidebar,
  });

  app.slots.experimental_threadAction({
    id: "project-workspace-projects",
    title: "Open project workspace",
    icon: "FolderOpen",
    group: "navigation",
    item({ thread, navigate }) {
      return {
        label: "Open project workspace",
        icon: "FolderOpen",
        run: () => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: `project/${thread.projectId}/thread/${thread.id}` }),
      };
    },
  });

  // "Remote file" editor tab, opened from the browser with
  // `{ mount, path }` params or from a deep link subPath when a mount is
  // connected.
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "project-workspace-ssh" },
    availability: "action",
    id: "editor",
    title: "Remote file",
    // Matches the file tab BB renders for a CodeMirror file opener.
    icon: "Code",
    component: RemoteFileEditor,
  });

  // "Remote terminal" tab, opened from the browser's right-click context menu
  // with `{ mount, path }` params. Starts a PTY shell on the SSH host.
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "project-workspace-ssh" },
    availability: "action",
    id: "terminal",
    title: "Terminal",
    icon: "Terminal",
    component: SshTerminal,
  });
});