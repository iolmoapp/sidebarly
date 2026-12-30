import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarViewProps,
  PluginSurfaceProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { startBrowserSync } from "./client/browser-sync";
import { installSidebarlyChatSearchNav } from "./client/chat-search-nav";
import { startCrossDeviceSync } from "./client/cross-device-sync";
import { registerSidebarlyHostClient } from "./client/host-rpc";
import { searchAgentMatchesRpc } from "./shared/rpc";
import {
  REMOTE_BROWSER_PANEL_ID,
  RemoteBrowserPanel,
  remoteBrowserPanelParamsSchema,
  type RemoteBrowserPanelParams,
} from "./client/remote-browser-panel";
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
  const stopHostRegistry = registerSidebarlyHostClient(client);
  const stopWorkspaceLauncher = installWorkspaceLauncher(client);
  const stopCrossDeviceSync = startCrossDeviceSync(client);
  const stopBrowserSync = startBrowserSync(client);
  const stopChatSearchNav = installSidebarlyChatSearchNav({
    ownSearchMatches: (input) => client.rpc(searchAgentMatchesRpc, input),
    getOwnHostId: () => null,
  });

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

  function BoundRemoteBrowserPanel(props: PluginWorkspacePanelProps<RemoteBrowserPanelParams>) {
    return (
      <SidebarlyHostContext.Provider value={hostContext}>
        <RemoteBrowserPanel {...props} />
      </SidebarlyHostContext.Provider>
    );
  }

  const cleanups = [
    stopHostRegistry,
    stopChatSearchNav,
    stopBrowserSync,
    stopCrossDeviceSync,
    stopWorkspaceLauncher,
    client.addWorkspacePanel({
      id: REMOTE_BROWSER_PANEL_ID,
      title: "Browser",
      icon: "Globe",
      params: remoteBrowserPanelParamsSchema,
      identity: (p) => p.browserId,
      Component: BoundRemoteBrowserPanel,
    }),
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
