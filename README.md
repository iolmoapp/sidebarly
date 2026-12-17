# Sidebarly

True 3-level sidebar tree (`Projects → Workspaces → Tabs`) with bidirectional top-tab synchronization, manual-move pins, full-text chat & terminal search, and a live Archived tree for [Paseo](https://paseo.sh).

![Sidebarly Hero](assets/hero.png)

## Features

- **True 3-level hierarchy:** Projects collapse into clean, collapsible Workspaces (no harness logo), and every Session and Terminal nests directly underneath with its real title and monochrome icon (plus same-workspace sub-agents indented under their parent session).
- **Synchronized top tab bar & manual-move pins:** Sessions and terminals share one unified **Tabs** order across both the top tab bar and the sidebar (`Recent activity`, `Name (A–Z)`, `Created (oldest first)`). Other tab types (files, diffs, plugin panels, browsers) stay in the top bar only at their manual positions. Dragging a session or terminal manually in the top bar syncs to the sidebar and reveals a clickable **Pin** only on that row — click the pin (or drag it back) to restore its rule-ordered spot in both places.
- **Separated Archived tree:** Below active projects, an expandable **Archived** section displays archived projects, workspaces, and archived sessions with the exact same 3-level structure and 3-level ordering rules, updating live when anything is archived.
- **Fast search with Paseo Shortcuts integration:** Focus search with `Shift+Cmd+S` / `Ctrl+Shift+S` (rebindable in **Paseo Settings → Shortcuts**). Choose **Title only** (matches session titles and hides terminals while typing) or **Title + chat & terminals** (read-only SQLite chat search on `$PASEO_HOME/paseo.db` + live terminal scrollback capture), and toggle **Include archived in search** anytime.
- **Inline quick controls & standalone Settings screen:** One-click **Collapse all / Expand all** (projects, workspaces, and archive) plus a quick popover for search options and 3-level ordering (`Projects`, `Workspaces`, `Tabs`), with **Sidebarly settings…** opening a dedicated standalone settings screen.
- **Clean hover actions:** Hover any session or terminal row to access **Rename** (native agent & terminal rename), **Copy ID**, and **Archive / Close** positioned cleanly to the left of the pin and status dot.

![Before and After](assets/before-after.png)

![Synced Tabs, Manual-Move Pins & Full-Text Search](assets/search-and-sync.png)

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
