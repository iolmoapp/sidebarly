import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarViewProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { startCrossDeviceSync } from "./client/cross-device-sync";
import { SIDEBARLY_VIEW_ID, SidebarlySettingsScreen } from "./client/settings-screen";
import {
  FOCUS_SEARCH_ACTION_ID,
  SETTINGS_SCREEN_ID,
  SidebarlyView,
} from "./client/sidebar-view";
import { installWorkspaceLauncher } from "./client/workspace-launcher";
import { SidebarlyHostContext, extractHostContext } from "./client/workspace-layout";

export default function contribute(client: PluginClientContext) {
  const hostContext = extractHostContext(client);
  const stopWorkspaceLauncher = installWorkspaceLauncher(client);
  const stopCrossDeviceSync = startCrossDeviceSync(client);

  function BoundSidebarView(props: PluginSidebarViewProps) {
    return (
      <SidebarlyHostContext.Provider value={hostContext}>
        <SidebarlyView {...props} />
      </SidebarlyHostContext.Provider>
    );
  }

  function BoundSettingsScreen(props: PluginSurfaceProps | PluginScreenProps) {
    return (
      <SidebarlyHostContext.Provider value={hostContext}>
        <SidebarlySettingsScreen {...props} />
      </SidebarlyHostContext.Provider>
    );
  }

  const cleanups = [
    stopCrossDeviceSync,
    stopWorkspaceLauncher,
    client.addSidebarView({
      id: SIDEBARLY_VIEW_ID,
      title: "Sidebarly",
      description:
        "3-level tree: Projects → collapsible Workspaces → nested Sessions and Terminals.",
      Component: BoundSidebarView,
    }),
    client.addScreen({
      id: SETTINGS_SCREEN_ID,
      title: "Sidebarly",
      Component: BoundSettingsScreen,
    }),
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: "Sidebarly",
      icon: "ListTree",
      Component: BoundSettingsScreen,
    }),
    client.addAction({
      id: FOCUS_SEARCH_ACTION_ID,
      title: "Focus Sidebarly search",
      icon: "Search",
      context: "global",
    }),
    client.addKeybinding({
      action: FOCUS_SEARCH_ACTION_ID,
      combo: "Mod+Shift+S",
    }),
    client.addCommandCenterItem({
      id: "toggle-sidebarly",
      title: "Toggle Sidebarly sidebar",
      icon: "ListTree",
      context: "global",
      async onSelect() {
        await client.sidebarView.toggle(SIDEBARLY_VIEW_ID);
      },
    }),
    client.addCommandCenterItem({
      id: "open-sidebarly-settings",
      title: "Open Sidebarly settings",
      icon: "SlidersHorizontal",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SETTINGS_SCREEN_ID });
      },
    }),
  ];

  return () => {
    for (const stop of cleanups) {
      void stop();
    }
  };
}
