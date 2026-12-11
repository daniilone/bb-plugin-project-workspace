# Changelog

## Project Workspace 0.1.0

First standalone version. Includes per-project SSH connections and folder
mappings, thread navigation, local Git indicators, on-demand comparison, and
editing and file transfers between the two trees.

## Upstream SSH FS history

- **Optional delete confirmation**: the settings menu now has **Confirm before
  deleting files and folders** (on by default). Turn it off to delete remote
  files and folders immediately from the browser's trash button or right-click
  menu instead of dismissing a confirmation dialog first.
- **Connection groups in the sidebar**: every SSH FS config now has a
  user-chosen `group` (for example `SIT` or `DEV`), set in the add/edit dialog
  or the `configs` setting. The mounts panel lists each group under a
  collapsible header with its connection count; groups start collapsed and the
  sidebar remembers each group's expanded/collapsed state across navigation and
  reloads. Configs saved before grouping existed appear under a **Default**
  group.
- **Context menu: copy paths and priority ordering**: the browser's right-click
  menu can now **Copy Relative Path** (the root-relative path the browser
  navigates) and **Copy Path** (the absolute remote path, `<root>/<relative>`).
  Items are ordered by priority — create → transfer → terminal → modify →
  destructive → copy — and the separator lines between groups are gone, so the
  menu reads as one uninterrupted stack.
- **Upload files from the browser, with an Upload Status panel**: the right-click
  menu's **Upload file** now accepts several files at once. Files land in the
  right-clicked folder (a file row targets its parent, empty space targets the
  current folder) and stream in 512 KiB chunks over a plugin HTTP route, so
  large files are never buffered in memory. The left sidebar's collapsible
  **Upload Status** section lists every upload with a progress bar, byte count,
  and status, with a per-file cancel button, cancel all, and a trash icon that
  clears finished entries (after confirmation);
  the browser refreshes when the queue drains. Existing same-named files are
  replaced. (The previous folder-upload option was removed.)
- **Create files inside nested folders**: the **New file** duplicate check now
  looks at the folder being created in instead of the current directory. A
  same-named file in the parent no longer blocks creating `test.txt` inside an
  expanded (or not-yet-expanded) subfolder, and a real duplicate in that folder
  is still rejected.
- **Download files and folders from the browser**: the file tree's right-click
  menu now has **Download file** / **Download folder** (right-click a row, or
  empty space to download the current folder). A confirmation dialog appears
  before anything starts. Downloads stream over a plugin HTTP route instead of
  RPC: files are served as-is and folders as a ZIP archive built on the fly
  from SFTP, so nothing is buffered in memory and the SSH connection stays
  leased until the transfer finishes. A folder download skips symlinks,
  special files, and entries the SSH user cannot read (an unreadable file used
  to stall the ZIP forever); the archive contains the folder's contents, not an
  extra top-level directory.
- **Terminal tabs show the SSH endpoint**: a non-tmux terminal tab is now
  titled `user@host:port · <start directory>` (port defaults to 22) instead of
  `Terminal: <dir>`, so tabs opened on different hosts are easy to tell apart.
- **Mobile terminal key bar**: the remote terminal now shows the same touch
  keyboard controls as BB's built-in terminal on coarse-pointer devices —
  **Esc**, **Tab**, **Ctrl** (one-shot `^` modifier), **←**, **↓**, **↑**,
  **→**, **Enter**, and a **More** row with **^C**, **^D**, **Home**, **End**,
  **Paste**, and a **keyboard show/hide** button. Arrow keys honor application
  cursor-key mode (DECCKM), keys keep the soft keyboard open while pressed, and
  the terminal refits through a `ResizeObserver` plus `visualViewport` events so
  rotating the device or opening the keyboard no longer leaves the grid at the
  wrong size.
- **Config form: connection-first fields and Test connection**: the add/edit
  dialog now leads with **Host**, then **User** + **Port**, then **Name**, with
  **Root** above **Key path** and the password last. A **Test connection**
  button checks the current, unsaved form values without saving them — it uses
  the typed password, falls back to the saved one when the field is blank, and
  reports the latency or the SSH error inline.
- **UI polish across the plugin**: the mounts panel, browser, editor, terminal,
  and dialogs now share the same compact surfaces, spacing, and empty/loading
  states. Mount cards show a status badge and a labeled **Connect**/**Disconnect**
  action; the browser hides the size and modified columns with container queries
  instead of viewport breakpoints (so narrow panels stay readable) and shows a
  live filter match count; the editor toolbar shows an explicit
  **Unsaved**/**Saving**/**Save failed** pill; config and import errors render as
  inline alerts; and the panel footer is a collapsible **Secrets & CLI** section.
  The filter is labeled **Filter this folder**, and the browser's refresh action
  is now a reload icon with a **Reload** tooltip.
  The mounts panel now clamps to 208–512px so its toolbar and cards never crush.
- **Filter matches inside expanded folders**: the name filter now keeps an
  expanded ancestor visible when a matching file or folder lives inside it.
  Previously every row had to match on its own, so expanding `apps` and
  filtering for `alpha` hid the whole folder (and showed "No matches") even
  when `apps/alpha.txt` matched. Non-matching siblings stay hidden.
- **Explorer-style address bar**: the breadcrumb path is now editable in
  place, Windows Explorer style — click the bar (or the empty space after the
  crumbs) and it becomes a path field; **Enter** or **Go** jumps, **Escape**
  or clicking away cancels. It accepts a root-relative path (`src/app`) or
  the full remote path (`/srv/app/src/app`, `~/code/src/app`) — the mount
  root is stripped automatically, and duplicate slashes and `.` segments
  collapse. `..`, `\`, and NUL bytes are refused in the UI, before any RPC
  call. Crumbs still navigate on click and are separated with `>` chevrons.
- **File tab and search panel match the CodeMirror plugin**: the remote-file tab
  now uses the code icon, and its header is the same toolbar as the CodeMirror
  file opener — a file-type glyph, a click-to-copy path that front-truncates with
  the browser's own ellipsis, a reload button, the unsaved/saving/error dot, and
  a plain save button. The built-in find/replace panel now uses the same input,
  button, border, and match-highlight styling as the CodeMirror plugin.
- **CodeMirror editor**: the remote file editor now uses CodeMirror 6 instead of
  a plain textarea. Syntax highlighting covers every language in
  `@codemirror/language-data` (resolved from the remote filename), with line
  numbers, bracket matching, folding, autocomplete, undo/redo, and BB's active
  code theme. Find/replace is CodeMirror's built-in panel (**Ctrl/Cmd+F**;
  **Ctrl/Cmd+H** opens it with the replace row) — match case, whole word,
  regex, next/previous, replace, and replace all. Ctrl/Cmd+S still saves. The
  old custom highlight layer and Monaco-style find widget are gone.
- **No more "example/example" from a fast double-click**: a directory listing is now tagged with the path it came from and only rendered once it matches the current directory, so a folder clicked again before its slow response lands no longer resolves the previous directory's entry name against the new path (which navigated into a bogus doubled path and errored). In-flight listings are also superseded by newer navigation, so a slow response can’t overwrite the directory you already moved to.

- **Tmux session create repaired**: the pane command now actually invokes `ssh`. It previously started with ssh's options, so the shell tried to run `-p` and the session died instantly — surfacing as "Could not establish SSH connection". The pane also authenticates the way the plugin does (saved keyPath/passphrase, or a saved password fed through `SSH_ASKPASS`), so a password-only host connects without waiting for someone to type it. Success is detected through a `LocalCommand` marker instead of guessing from `pane_current_command`, and failures now report ssh's own last output.
- **Terminal tabs**: clicking a tmux session in the mounts panel no longer fails with "Invalid terminal parameters". The tab now opens with a valid path (mount root) and carries the session's own mount name, so it attaches on the correct host even when a different mount is currently selected.
- **Tmux sessions run locally**: tmux sessions created from the SSH FS page now live on the machine running bb (your WSL/Linux machine), not on the remote SSH host. `tmux ls` and `tmux attach -t <name>` work outside bb against the same sessions listed in the mounts panel. Opening a tmux tab runs `tmux new-session -A -s <name>` locally and executes `ssh` into the mount's host inside the tmux pane, so the session survives after you close the tab.
- **Build fix**: local tmux execution moved to `lib/tmux-server.ts` (Node-only), so the frontend bundle no longer imports `node:child_process` / `node:util` and `bb plugin build` succeeds again. Shared pure helpers stay in `lib/tmux.ts`.
- **Export / Import configs**: the mounts header has **Export** (downloads
  `sshfs-connections.json`) and **Import** (paste JSON or pick a file; same
  names are replaced, new ones added) buttons. A new `configs_export` RPC
  returns the full connection file (configs + saved passwords/passphrases)
  and `configs_import` accepts the same format, so exports now carry saved
  secrets. The CLI mirrors it: `bb sshfs export` prints the configs as JSON
  (or writes a file with `--file`), `bb sshfs import <file>` (or `-` for
  stdin) merges them in. The file format is
  `{"version":1,"configs":[{"name":…,"secrets":{…}}]}`; bare arrays and `bb
  sshfs list --json` output import too.

  > [!WARNING]
  > Exports contain plaintext credentials — keep the file safe.
## 0.2.0 — 2026-10-27
- **Editor find & replace bar layout**: the show-replace toggle stays on the left
  before the find field whether or not replace is shown; the replace row uses a
  28px leading spacer so both fields share the same 28px start offset. The bar is a
  CSS grid with a shared capped input track (`minmax(80px, 280px)`), so the Find and
  Replace inputs are always the same width and the find field stretches to the end
  of the replace field (edges aligned). Inline icons (match-case, whole-word, regex,
  count, prev/next, close / preserve-case, replace, replace-all) hug right after
  the field instead of spreading to the far edge, so the bar no longer sprawls wider
  on the replace side.

 - **Find & replace in the editor**: a Monaco-style widget — **Ctrl/Cmd+F**
   opens find, **Ctrl/Cmd+H** adds the replace row. Monaco-like layout with
   icon buttons (prev/next chevrons, replace toggle, close) and glyph toggles
   **Aa** (match case), **ab** (whole word), **.*** (regex) inline to the
   right of the find field, and **aA** (preserve case) in the replace row
   (Alt+C/W/R/P). Live highlights over the text (current match emphasized),
   match count with next/prev (Enter / Shift+Enter), circular-arrow **↻**
   (replace) / same with a center dot **⊙** (replace all) icon buttons, red
   input border on no-results or an invalid expression; `$&`, `$$` (and `$1`-`$99` in
   regex mode) expand in replacements. Escape closes the widget and removes the
   highlights.
- **Editor toolbar**: simplified to show only the file path (truncated from
  the front so the filename stays visible), save, and reload icon buttons
  (removed the mtime, file-size, and dirty-status text). The find/replace bar
  has tighter spacing, tooltips on every icon button, and collapses non-essential
  toggles (match case, whole word, regex, preserve-case, count, replace actions) on
  narrow panels so only the find/replace fields, prev/next, close, and replace-toggle
  remain.
  - **Right-click create menu**: **New file / New folder** moved out of the
   browser toolbar into a text-only context menu — right-click a row or empty
   space in the listing to create in the current directory. Right-clicking a
   folder entry creates inside that folder (and right-clicking a file entry
   creates in that file's parent directory), so the create target always
   matches the entry you right-clicked instead of the breadcrumb path.
  Expanded folders no longer get stuck on "Loading" after a create/rename/delete/
   refresh: `invalidate()` now clears the children cache alongside the listing
   cache, so `loadChildren` actually re-fetches instead of bailing out on stale cache.
- **Rename / Delete in the context menu**: right-click any entry — including
  expanded folder children — to Rename or Delete it from the context menu, not
  just via the top-level hover buttons. The right-click target (not the
  breadcrumb path) determines the create/rename/delete target path, so
  operations on nested children use the correct root-relative path.
- **Name filter**: the browser toolbar now has a filter box that hides files
  and folders whose name doesn't contain the typed text (case-insensitive,
  applies to expanded children too), with a clear button and a "No matches"
  state.
- **Unsaved edits survive tab switches**: the editor keeps a draft of every
  keystroke (frontend-only, per `mount:path`) and restores it when you come
  back, so switching editor tabs or leaving the panel never discards work
  silently. Reopening a file that still has an unsaved draft asks **Keep
  draft / Discard / Cancel** instead of restoring it silently.
- **Sortable listing**: click the **Name** / **Size** / **Last modified**
  column headers to sort the browser (asc/desc, mtime defaults to
  newest-first); the choice persists across mounts and reloads. Expanded
  folders sort with the same rule.
- **Expandable folders**: the **>** chevron on a dir row expands/collapses
  its contents in place (nested, cached per mount), while clicking the
  folder row still navigates into it — peek without leaving the path.
- **Browser toolbar layout**: the path breadcrumb is its own full-width row
  with the tools (new file / new folder / refresh) in a separate row below,
  left-aligned, using the plain header styling.
- **Icon consistency**: the browser's mount-root button and empty state now
  use the built-in `Terminal` icon like the nav panel and settings branding.

- **Remote SSH terminal**: right-click any folder (or file, for its parent
  directory) in the browser and choose **Open terminal** to launch an xterm.js
  terminal tab connected to a PTY shell on the remote server. The shell starts
  in the right-clicked directory (resolved against the mount root on the
  server), not the breadcrumb path — matching the context menu's existing
  create/rename/delete behavior. Terminal output streams via BB realtime;
  resizing the tab sends a PTY resize to keep the remote shell in sync.

## 0.2.0 — 2026-10-27

- **Fix remote writes**: the file mode was passed where ssh2 expects the open
  flags, so real servers rejected saves of 0644 files ("write …: not found")
  or truncated them empty. Writes now open with proper `w` flags and keep the
  original permissions.
- **Test connection**: plug button per mount row (and `bb sshfs test <name>`)
  verifies SSH auth + SFTP channel + root resolution and reports latency; an
  already-open connection is reused, not closed.
- **Multiple servers as tabs**: every connected mount shows as a tab above the
  browser, so switching between servers is one click (the first connected
  mount is auto-selected on load).
- **Collapsible + resizable mounts panel**: hide the list with the panel
  button (reopened from a `Mounts` button in the browser area) and drag its
  edge to resize; panel size/visibility persist across reloads.
- **Icon fixes**: SSH FS uses the built-in `Terminal` icon everywhere (nav
  panel, plugin settings/branding, the browser's mount-root breadcrumb
  button, and the empty state); the mounts show/hide button uses
  `PanelLeft`, the connection-test button uses `Plug02`, and the editor saves
  with a real floppy-disk **Save** icon (registered by the plugin) with
  Reload as an icon button — all names now resolve in the BB host icon set
  instead of falling back to the default `Zap`.
- **Mount session memory**: the page remembers each mount's last directory
  and restores it when you return or switch tabs; mounts that were connected
  recently are auto-reconnected silently on return (no forced manual
  connect) as long as the session hasn't ended. Once a disconnected mount's
  window has elapsed, its remembered directory is forgotten so the next
  connect lands on the mount root again. Window configurable via the
  `sessionRememberSeconds` setting (default 600 s, 0 = off); manual
  disconnects always end the session but keep the directory, and after
  disconnecting everything the page returns to the neutral hint — it never
  parks the browser on a disconnected mount with a connect prompt.

## 0.1.0 — 2026-10-27

Initial release: mount remote directories over SSH (SFTP) and browse, open,
edit, and save files, mirroring vscode-sshfs.

- Configs (free-form `name`, `host` only + `user`, `port`, `root`,
  `keyPath`) stored in the `configs` setting; passwords/passphrases in a
  server-only `secrets` setting — saveable and clearable from the config
  dialog via the `secrets_set` RPC.
- One reused connection per mount with configurable idle close
  (`idleTimeoutSeconds`).
- SSH FS sidebar page: mount list with connection state, breadcrumb file
  browser (navigate, open, new file/folder, rename, delete, refresh).
- Remote file editor tab with dirty tracking, Ctrl/Cmd+S save, and binary /
  size-cap refusal (4 MiB read, 2 MiB write).
- `bb sshfs` CLI: `list`, `connect`, `disconnect`, `ls`, `cat`, `write`,
  `mkdir`, `rm`, `mv`.
- Root confinement (traversal refused before connecting), recursive delete,
  `~` root expansion via remote `$HOME`.
- Tests: path/config units, SftpManager lifecycle, realSession against an
  in-memory SFTP, fake-plugin-host RPC/CLI harness, frontend slot tests, and
  end-to-end smoke over a real in-process ssh2 server.