# Sidebarly

True 3-level sidebar tree (`Projects → Workspaces → Tabs`) with bidirectional top-tab synchronization, manual-move pins, full-text chat & terminal search, and a live Archived tree for [Paseo](https://paseo.sh).

![Sidebarly Hero](assets/hero.png)

## Features

- **Live Working & Finished strip:** Pinned below the search bar and separated above active projects, working sessions (blue dot) sit on top and unread finished sessions (green dot, most recent first) sit directly below. Clicking a session expands and highlights it inside active projects too.
- **True 3-level hierarchy:** Projects collapse into clean, collapsible Workspaces (no harness logo), and every Session and Terminal nests directly underneath with its real title and monochrome icon (plus same-workspace sub-agents indented under their parent session).
- **Synchronized top tab bar & manual-move pins:** Sessions and terminals share one unified **Tabs** order across both the top tab bar and the sidebar (**Temporal** recent-to-older `↓` / older-to-recent `↑` based on real prompt timestamps and Forkly inherited source timestamps so unarchiving or forking never bumps items, or **Alphabetical** A-to-Z `↓` / Z-to-A `↑`, independently configurable on Projects, Workspaces, and Tabs). Other tab types (files, diffs, plugin panels, browsers) stay in the top bar only at their manual positions. Dragging a session or terminal manually in the top bar syncs to the sidebar and reveals a clickable **Pin** only on that row — click the pin (or drag it back) to restore its rule-ordered spot in both places.
- **Monochrome Archived tree, two-step unarchiving & permanent delete:** Below active projects, a colorless, expandable **Archived** section displays projects, workspaces, and archived sessions with the exact same 3-level structure and 3-level ordering rules, updating live. Unarchiving an archived workspace restores only the workspace (leaving its sessions under the workspace label in Archived); unarchiving an active workspace label unarchives all archived sessions within it; unarchiving a session inside an archived workspace restores both.
- **Fast search with Paseo Shortcuts integration:** Focus search with `Shift+Cmd+S` / `Ctrl+Shift+S` (rebindable in **Paseo Settings → Shortcuts**). Choose **Title only** (matches session titles and hides terminals while typing) or **Title + chat & terminals** (read-only SQLite chat search on `$PASEO_HOME/paseo.db` + live terminal scrollback capture), and toggle **Include archived in search** anytime.
- **Inline quick controls & standalone Settings screen:** One-click **Collapse all / Expand all** (projects, workspaces, and archive) in the search bar plus a quick popover for search options and 3-level ordering (`Projects`, `Workspaces`, `Tabs`), with **Sidebarly settings…** opening a dedicated standalone settings screen.
- **Hover actions & irreversible trash can across every level:** Active and archived Projects, Workspaces, and Sessions include confirmed irreversible **Delete** (`Trash2`) alongside **Archive / Unarchive** (with archived project and workspace labels scoped strictly to archived data without affecting active projects or workspaces).

![Search Filters & Down-Right Controls](assets/search-and-sync.png)

![Workspace + Menu (Pills-Synced) & Archived Tree](assets/workspace-menu.png)

## Requirements

- Paseo `>=0.21.5` (daemon & app)
- Node `>=22.5` on the daemon host (for `node:sqlite`)

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/sidebarly
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/sidebarly
```

Then select **Sidebarly** under **Settings → Sidebar → Sidebar view** (or press `Cmd+K` → **Toggle Sidebarly sidebar**).

## License

MIT
