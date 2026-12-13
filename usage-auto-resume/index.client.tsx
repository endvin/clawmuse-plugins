import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AutoResumeScreen } from "./client/screen";
import { ProviderSettingsScreen } from "./client/settings";
import { registerQueuePills } from "./client/register-queue";
import { registerResumePills } from "./client/register-resume-pill";
import { registerResumeNoticeRenderer } from "./client/resume-notice";
import { messages } from "./client/messages";

// Same ID as the 0.10 sidebar item, so saved `/plugin/usage-auto-resume/scheduled` links keep opening it.
const SCREEN_ID = "scheduled";

function AutoResumeItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="AlarmClock"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "providers",
    title: messages.message("settingsTitle"),
    icon: "AlarmClock",
    Component: ProviderSettingsScreen,
  });
  const removeScreen = client.addScreen({
    id: SCREEN_ID,
    title: messages.message("screenTitle"),
    Component: AutoResumeScreen,
  });
  const removeSidebarItem = client.addSidebarHeaderItem({
    id: SCREEN_ID,
    title: messages.message("sidebarTitle"),
    Component: AutoResumeItem,
  });
  const removeNoticeRenderer = registerResumeNoticeRenderer(client);
  const removeQueuePills = registerQueuePills(client);
  const removeResumePills = registerResumePills(client);
  return async () => {
    removeResumePills();
    removeQueuePills();
    await removeNoticeRenderer();
    await removeSettings();
    await removeSidebarItem();
    await removeScreen();
  };
}
