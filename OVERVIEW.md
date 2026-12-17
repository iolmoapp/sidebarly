Sidebarly replaces Paseo's sidebar list with a three-level tree view that preserves Paseo's actual hierarchy: projects on top, collapsible workspaces underneath without provider logos, and every session and terminal nested inside its workspace with its real title and monochrome icon.

## Three-level tree and synchronized top tabs

Instead of folding the first session of a workspace into the workspace row, Sidebarly keeps every level distinct:

- **Live status strip**: above active projects (below the search bar), Sidebarly surfaces working sessions (blue dot) at the top and recently finished sessions (green dot, most recent first) directly below. Clicking a session expands and highlights it inside active projects as well.
- **Projects** show the project icon, name, collapsed activity dot, and a `+` button to start a new workspace in that project.
- **Workspaces** appear indented under their project with a collapse chevron and no provider logo. Clicking a workspace row collapses or expands its sessions and terminals (or opens the workspace when empty). Hovering or right-clicking exposes Pin workspace, Rename, Copy path, and Archive.
- **Tabs (sessions and terminals)** nest together inside their workspace in one unified ordered list, with same-workspace sub-agents indented beneath their parent session. Hovering a session shows Rename, Copy ID, and Archive to the left of the status dot; hovering a terminal shows Rename, Copy ID, and Close (trash icon).
- **Top tab bar sync and manual-move pins** keep open session and terminal tabs in the workspace's top tab bar synchronized with the sidebar's Tabs sort order (`Recent activity`, `Name (A–Z)`, or `Created (oldest first)`). Non-session and non-terminal tabs (files, diffs, plugin panels, browsers) stay in the top bar at their manual positions and are not listed in the sidebar. Dragging a session or terminal to a different position in the top bar syncs that placement to the sidebar and displays a clickable pin on that row only; clicking the pin (or dragging the tab back to its sorted spot) removes the pin and restores the tab to its rule-ordered position in both the top bar and the sidebar.

## Search, quick controls, and archived tree

- **Search bar and shortcut**: focus the search input with `Shift+Cmd+S` (`Ctrl+Shift+S` on Windows and Linux), rebindable under Paseo Settings → Shortcuts. Toggle between **Title only** (filters session titles and hides terminals while typing) and **Title + chat & terminals** (matches across session titles, persisted chat messages, and open terminal scrollback).
- **Collapse all / Expand all**: one button beside the sort control collapses or expands every active project, active workspace, archived section, archived project, and archived workspace together.
- **Monochrome archived tree and unarchiving**: a separated, collapsible, monochrome Archived section below active projects displays projects (without colored project icons), workspaces, and archived sessions using the exact same three-level hierarchy and three-level ordering rules, updating live when items are archived or unarchived. Workspaces in Archived show hover and context-menu actions matching active workspaces with Unarchive instead of Archive: unarchiving a fully archived workspace restores only the workspace (leaving its archived sessions under the workspace label in Archived), while unarchiving an active workspace label unarchives all archived sessions inside it. Archived sessions include Rename, Copy ID, and Unarchive (automatically restoring the workspace too if it was archived). Toggle **Include archived in search** to keep archived matches visible during search or hide the Archived section while filtering.
- **Quick menu and standalone settings screen**: the `↕` button in the search bar opens an inline menu for search scope, archived search inclusion, 3-level ordering (Projects, Workspaces, Tabs), collapse/expand all, and **Sidebarly settings…**, which opens a standalone Sidebarly settings screen.

## Setup

No accounts, tokens, or external tools are required. Requires Paseo 0.21.5 or later on the daemon and app, and Node 22.5 or later on the daemon host (used for built-in `node:sqlite` during full-text chat search).

After installation, select **Sidebarly** under **Settings → Sidebar → Sidebar view**, or run **Toggle Sidebarly sidebar** from the Command Center.

## Data, permissions, and limits

Sidebarly runs locally on the daemon host and makes no external network requests. Its build step runs `npm ci --omit=dev --ignore-scripts` to install `@getpaseo/client`.

For actions the plugin SDK does not expose directly (renaming agents, terminals, and archived workspaces, listing archived workspaces and archived sessions, unarchiving sessions and restoring archived workspaces, and capturing open terminal scrollback during content search), the server handler reads `config.json` and `local-credential` from `$PASEO_HOME` and connects strictly to the local daemon endpoint. When **Title + chat & terminals** search is active, the server opens `$PASEO_HOME/paseo.db` in read-only mode to search non-retired timeline text across chats on the local host. Collapse states, manual-move tab pins, and display settings are stored in Paseo device settings.

Hosts that do not advertise `terminalCollection` degrade gracefully without showing terminals. Workspace-only tabs that do not support Paseo's Explorer location (such as browser panels) are left untouched in the top tab bar without throwing.
