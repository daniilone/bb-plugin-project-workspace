# Project Workspace for BB

Project Workspace brings each BB project's threads, local files, and server
files into one place. Open a BB project, connect to a server over SSH,
and configure which folders to compare and transfer over SFTP.

Based on [SSH FS by mifhud](https://github.com/mifhud/bb-plugin-sshfs), under the
MIT license. See [LICENSE](LICENSE) for the original copyright notice.

## Quick start

Requires BB 0.52 or later and Node.js 22.

Install from GitHub:

```sh
bb plugin install git:https://github.com/daniilone/bb-plugin-project-workspace.git@main
```

For local development, run these commands from a checkout:

```sh
npm ci
npm run build
bb plugin install .
```

Open **Project Workspace** in the BB sidebar and choose a project. The **Files**
tab opens that project’s default source folder on its BB machine. Use **SSH
connection** to add a server and **Add mapping** to pair a project folder with
a server folder.

This plugin has its own connection and mapping settings. If you already
use SSH FS, set up the connection and mappings in Project Workspace.

## 1. Add a config

```sh
bb plugin config project-workspace set configs '[{"name":"prod","group":"SIT","host":"10.0.0.5","user":"deploy","root":"/srv/app"}]'
```

`host` is the host only — the SSH username lives in its own `user` field.
Optional fields: `group` (the sidebar section the connection is listed under;
defaults to `Default`), `port`, `root` (default `/`; `~/path` expands to the
remote home), and `keyPath`. Names are free-form labels (spaces and uppercase
are fine). Manage configs from the **SSH connections** page (add/edit/delete + connect)
or edit the `configs` setting directly in the plugin settings UI. Connections
with the same `group` are shown together under a collapsible group header in
the sidebar. Groups start collapsed, and the sidebar remembers each group's
expanded/collapsed state across navigation and reloads.

## 2. Authenticate

Auth order: `keyPath` (with optional `passphrase`) → `password` → `ssh-agent`
(`$SSH_AUTH_SOCK`, the vscode-sshfs default). Secrets live server-side in a
secret setting. The config dialog saves or clears a password through a
dedicated RPC, and the CLI does the same:

```sh
bb plugin config project-workspace set secrets '{"prod":{"password":"…","passphrase":"…"}}'
```

## 3. Export and import configs

The **SSH connections** page's mounts header has **Export** and **Import** buttons
(next to **Add**). Export downloads `project-workspace-connections.json`; Import accepts
that file (or pasted JSON) and merges it in — configs with the same name are
replaced, new ones are added.

> [!WARNING]
> The export file contains **plaintext passwords and key passphrases**
>(`"secrets"` inside each config row). Treat it like a credentials file:
share it only through a secure channel and delete it when done.

The file is a JSON envelope:

```json
{
  "version": 1,
  "configs": [
    { "name": "prod", "host": "10.0.0.5", "user": "deploy", "root": "/srv/app",
      "secrets": { "password": "…", "passphrase": "…" } }
  ]
}
```

The CLI covers the same feature headlessly:

```sh
bb project-workspace export                 # print the config JSON incl. secrets (or: > project-workspace-connections.json)
bb project-workspace import project-workspace-connections.json   # merge; same names replace
bb project-workspace import -               # read the JSON from stdin
```

`bb project-workspace list --json` output is accepted as an import too.

## 4. Browse and transfer files

- In **Local files**, click **Choose folder** and allow access in the browser
  prompt. Browse that folder on the left and the SSH mount on the right.
  The browser remembers your choice and may ask you to reconnect the folder
  when you return. This uses the File System Access API in supported clients,
  such as desktop Chrome and Edge over HTTPS.
- Select local files and click **Upload to server** to send them to the open
  server folder. If a name already exists there, that upload reports a
  conflict in **Upload Status**.
- Select server files or folders and click **Copy to local folder** to save
  them in the open local folder. Server folders arrive as ZIP archives.
  Downloads use numbered names when the original name is already taken.

- Open **SSH connections** in the sidebar, click **Connect** on a mount, and browse the
  remote tree with breadcrumbs: the **>** chevron expands/collapses a folder
  in place, clicking the folder row navigates into it, and files open in an
  editor tab. Click the **Name** / **Size** / **Last modified** headers to
  sort the listing. Connected mounts appear as tabs at the top of the browser
  so you can jump from server to server; the mounts panel (list) can be hidden
  with the
  panel button, resized by dragging its edge, and reopened from the `Mounts`
  button in the browser area.
- The address bar doubles as breadcrumb and path input: click it (or the
  empty space after the crumbs) and it becomes a text field, Explorer-style.
  Type a root-relative path (`src/app`) or the full remote path
  (`/srv/app/src/app`, `~/code/src/app`) — the mount root prefix is stripped
  automatically. Duplicate slashes and `.` segments collapse; `..`, `\`, and
  NUL bytes are refused before any RPC. **Enter** (or **Go**) jumps there,
  **Escape** or clicking away cancels. The bar mirrors the current directory
  whenever you navigate by crumb or row.
- The plug button on a mount row (or `bb project-workspace test <name>`) verifies the
  connection end-to-end: SSH auth, SFTP channel, and root resolution — the
  connection is closed again unless it was already open.
- The editor loads the file over SFTP, tracks unsaved changes, and saves back
  with **Save** or Ctrl/Cmd+S. Switching tabs or leaving the panel keeps your
  unsaved edits — they are restored when you return; reopening a file that
  still has an unsaved draft asks **Keep draft / Discard / Cancel**. Binary
  files and files over 4 MiB are refused with a clear message. The editor is
  built on CodeMirror 6, with syntax highlighting for every language in
  `@codemirror/language-data` (resolved from the remote filename) and BB's
  active code theme. Its built-in find/replace panel opens with
  **Ctrl/Cmd+F** (or **Ctrl/Cmd+H**) and provides match case, whole word,
  regex, next/previous, replace, and replace all.
- **New file** and **New folder** live in the right-click context menu (on a
  row or on empty space); rename and delete stay as row actions. The filter
  box hides files and folders whose name doesn't contain the typed text;
  inside an expanded folder, a matching item keeps its ancestor folder visible
  so the hit is reachable.
- **Download file** / **Download folder** are in the same right-click menu
  (right-click a row for that item, or empty space for the current folder).
  A confirmation dialog appears first, then the download streams over the
  plugin's HTTP route — files as-is, folders as a ZIP archive built on the
  fly. Right-clicking a row also offers **Copy Relative Path** and **Copy
  Path**, and menu items are ordered by priority with no separator lines.
  Symlinks, special files, and entries the SSH user cannot read are
  skipped, so one bad file cannot abort the archive. Nothing is buffered in
  memory, so large files and folders work; the SSH connection stays open
  until the transfer ends.
- **Upload file** sits next to the create tools in the right-click menu and
  accepts several files at once. Picks go into the right-clicked folder (a file
  row targets its parent; empty space targets the current folder). Files stream
  to the plugin's HTTP route in 512 KiB chunks, so large uploads are not
  buffered in memory. The left sidebar's collapsible **Upload Status** section
  shows each upload's progress, byte count, and status, with a per-file cancel
  button, cancel all, and a trash icon that clears finished entries (after
  confirmation); the browser
  refreshes when the queue drains. Existing same-named files are replaced.
- The CLI covers the same surface headlessly:

```sh
bb project-workspace list                 # configs + connection state
bb project-workspace export                 # configs + secrets as JSON (stdout)
bb project-workspace import file.json     # merge configs from an exported file (secrets included)
bb project-workspace connect prod         # open the SSH connection
bb project-workspace test prod            # verify auth + SFTP + root, then close
bb project-workspace ls prod src          # list (root-relative)
bb project-workspace cat prod src/app.ts  # print a text file
bb project-workspace write prod src/app.ts --content "…"   # overwrite a file
bb project-workspace mkdir prod src/new
bb project-workspace mv prod a.txt b.txt
bb project-workspace rm prod old-dir      # recursive
bb project-workspace disconnect prod
```

## Project workspace

Open **Project workspace** from the BB sidebar, or choose **Open project
workspace** in a thread's action menu. Select any BB project from the list in
the left sidebar. Projects open in **Threads** on the first visit. Project
Workspace remembers each project's last section, folders, and selected threads
on this device. Search the sidebar by project name. Use the project menu to
pin, rename, delete, or move a project up or down. You can also drag projects
to reorder them within their group. Ordering is saved in BB and pins are saved
on this device. Use **New project** to add a machine folder to BB as a project.
The Threads view opens the existing BB conversation in the workspace.
**New thread** opens the native composer in the Threads view, with the current
project selected. After sending the first message, the new conversation opens
in Project Workspace. When no thread is selected, the composer opens automatically.

Use the row’s **…** button or right-click to open BB’s thread actions, including
rename, pin, move, read state, archive, and delete. The list shows live statuses,
pinned threads, and sections for the selected project. Use **Archive** to browse
and restore archived threads, or **Select** to act on several threads together.
The title filter applies to the threads loaded in the current view.

Install and enable [Orchestrator](https://github.com/daniilone/bb-plugin-orchestrator) to select a team or coordinator in Project Workspace.
The workspace and standard BB threads share Orchestrator's profiles and team discussions.

Open **Orchestrator → Teams** to configure teams with a lead and workers, each with
its own provider, model, and instructions. Use **Orchestrator → Coordinators**
to set up a coordinator with its own model, instructions, and available teams.
Use **This project** for profiles within one project and **Global library** for profiles
available across projects. On the Projects page, **Orchestrator** opens the global library. A global coordinator can use global teams. A project coordinator can
use both global teams and teams in its own project.

**New team** and **New coordinator** open editable templates. Use **Start blank**
to fill in the profile yourself. Use **Duplicate** to create a copy, then choose
where to save it. A coordinator copied to the global library can use existing
global teams or copies of its linked project teams.

In a new thread, open **Orchestrator** in the message composer, choose a team or
coordinator, and select **Start with profile**.
Selecting a profile instructs the agent to delegate every new request,
including short questions. A team lead assigns work to at least one worker.
A team coordinator assigns work to at least one available team and uses its
report in the final answer. Team and worker threads appear under their respective
parents. Choose **No profile** to remove this instruction from the thread.
New Codex threads started with Orchestrator look up the active profile before
each new request. Older Codex sessions can retain their original instructions and
tool list when resumed.

Open **Team chat** in a team lead or worker thread in Project Workspace to see
the team's assignments, updates, and results in order, with links to the working
threads. Each team assigned by a coordinator has its own discussion. The
ordinary **Thread** view contains the participant's work and is where you can
continue talking to that agent.

The lead posts a plan and sends the relevant context with each assignment.
Follow-up instructions and rechecks go to the existing worker thread. Workers
can read the shared discussion on demand and post progress or blockers without
starting turns for other participants. Worker outcomes are added when BB reports
that their thread has settled. The lead records the final team report for the
coordinator when the workers' assignments have finished.

For an existing thread, use **Orchestrator** in the message composer once the
thread and its assignments have finished their work. Changing the selection keeps the
thread's provider, model, and history. **Thread info**
shows BB's related threads, changed files, and environment details for the
selected conversation. **Open in BB** opens the conversation as a standard BB
thread page.

Choose a checkout or repository next to the project name or inside **Git**.
Both controls share the same selection, and **Files** opens the selected root,
including BB worktrees and repositories discovered inside an environment.
The project remembers the selection on this client. If a checkout disappears
from a complete list, the project uses its default checkout. If a nested
repository disappears, the project opens the main repository of that checkout.

Use **Changes** to inspect diffs, stage files or individual hunks, resolve
conflicts, and commit. **History**
shows commits and their patches. **Review** compares against a branch and shares
Viewed marks with BB. **Git actions** includes sync, rebase, stash, tag, reset,
and other repository operations.

In **Changes**, right-click a file and choose **Open working file** to open it
in the same viewer used by **Files**. For mapped files, **Differences** and **Server**
use the project's SSH connection. Choose **Upload to server** from the same
menu to upload a single file. To upload a group, check the files and
right-click any checked row. Uploads use the selected checkout's working copy,
including for staged entries. Unmapped files keep their relative paths under
the server folder currently open in **Files**. Replacing an existing
server file requires confirmation. Follow progress and errors in **Upload
Status**. Deleted entries can be inspected in the Git diff.

**Git terminal** opens a BB shell in the selected checkout. It supports the
Git commands, interactive editors, and credential prompts available on that
machine. With a connected SSH mapping, **SSH Git terminal** opens in the
mapped server folder.

1. In **Files**, open **SSH connection** to create or edit the project's
   connection. Use the separate **SSH connections** page to manage shared
   connection settings.
2. Click **Add mapping** and fill in **Local folder** and **Server folder**.
   The local path is relative to the selected checkout root. For example, pair
   `src/assets` with `public/images`. Use `.` for the checkout root itself.
   The server path can be relative to the connection root or a full path
   within that root. The project's mappings and SSH connection are shared
   across its checkouts.

When you select a repository inside a checkout, matching still includes its
path from the checkout root. With `.` mapped to `deploy`, a file named
`src/app.ts` in the selected `packages/plugin` repository maps to
`deploy/packages/plugin/src/app.ts`. Server paths outside the selected local
tree can still be browsed on the server. The open server folder is shared
across the project's repositories.

BB stores connection assignments and mapping paths on its server. For older
mappings that were created by choosing a folder in the browser, set the path
relative to the project’s source folder in **Edit mapping**.

Browse the selected repository and the SSH root independently. Use the
chevrons to expand folders in either tree. The server lists folders before
files in every sort order. Rows outside the mappings have a faint orange
tint. The dot beside
each mapped name indicates identical content (green), differences (yellow),
or an entry found on only one side (red). A grey dot indicates a pending or
unverified comparison. Click the dot to check a file or folder, or use
**Check all** to compare the project's mapped folders. Opening a mapped file
checks that file. **Exclude from comparison** in the mapping accepts
one relative path per line. An excluded folder also excludes its contents.
Both trees show excluded rows with a faint violet background and skip them
when computing folder comparisons. In the local tree, right-click a mapped
file or folder to exclude it or include it again. Including a file inside an
excluded folder creates an exception for that file. The mapping editor
shows such exceptions with a leading `!`.

On the local side, Git changes appear in the filename color. Blue marks
changed tracked files, red marks untracked files, and orange marks ignored
files. Git status is read from metadata inside the project’s source folder.

Click a file and choose **Local** → **Edit local file** to edit in BB. **Save local file** and the
editor's save shortcut write to the project folder on its BB machine.

Use **Download to project** or **Upload to server** in the file view to copy
to the exact mapped path. BB asks before replacing an existing file.
An upload is staged on the server before it replaces an existing file.
Text preview, editing and line diffs support files up to 4 MiB.
The project file list follows BB’s directory browser filters. Project reads and
comparisons use BB’s file API, and downloads into the project are limited to
25 MiB per file.

## Constraints

- All paths are relative to the mount root; traversal outside it is refused
  before any connection is attempted.
- Reads are capped at 4 MiB and text-only (binary detection via NUL bytes /
  invalid UTF-8); text writes at 2 MiB. Browser uploads are chunked instead and
  are not subject to those caps (each chunk is capped at 512 KiB).
- Connections idle-close after `idleTimeoutSeconds` (default 60 s; 0 keeps
  them open) and reconnect on the next operation.
- SSH keepalives (`keepaliveInterval` 15 s, `keepaliveCountMax` 3) detect a
  dropped transport (Wi-Fi drop, NAT timeout) in about 45 s. A dead transport
  marks the mount disconnected immediately, publishes that state to the page,
  and is auto-reconnected from its remembered session; when the browser comes
  back online the page retries dropped mounts instead of requiring a manual
  disconnect/reconnect. A failed operation on a stale socket also invalidates
  the mount, so the next call reconnects. Both the loss and the recovery are
  announced with toasts (`Connection to X lost — reconnecting…` then
  `Reconnected X`); manually disconnecting does not raise the loss toast.
- Tmux sessions live on the machine running bb, and their pane runs `ssh`. The
  pane uses `ServerAliveInterval`/`TCPKeepAlive`, so a dropped connection
  (network glitch) is detected in ~45 s; `remain-on-exit` keeps the session
  alive as a dead pane. A dropped session shows **ssh down** with a
  **Reconnect** button that respawns the pane's `ssh` in place, without
  recreating the session, and a toast announces the drop while the tmux list is
  being polled.
- The page remembers each mount's session: the last directory browsed is
  restored when you come back or switch tabs, and a mount that was connected
  recently is auto-reconnected silently on return instead of forcing a manual
  connect. How long a session is remembered is `sessionRememberSeconds`
  (default 600 s; 0 = never auto-reconnect). Once a disconnected mount's
  window has elapsed, its remembered directory is forgotten, so the next
  connect lands on the mount root again. Manual disconnects always end the
  session but keep the remembered directory; returning after disconnecting
  everything shows the neutral hint, never a connection prompt.
- `~` roots need a POSIX remote shell (`$HOME` via `exec`); plain absolute
  roots never do.
- vscode-sshfs extras (PuTTY sessions, hop/proxy, SFTP-sudo, remote terminals,
  shell tasks) are not implemented; keep the SFTP root and auth simple.

## Development

```sh
npm test                      # unit + harness + in-process SSH smoke tests
npm run build                 # bb plugin build
```

The smoke tests run a real ssh2 `Server` over loopback (no sshd needed) and
exercise the full client stack: connection, browse, open, edit/save, rename,
delete, `~` expansion, and the size cap.
