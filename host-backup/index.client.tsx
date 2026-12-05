import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BackupScreen } from "./client/backup-screen.js";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "backup",
    title: "主机备份与恢复",
    icon: "HardDrive",
    Component: BackupScreen,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "backup",
    title: "打开主机备份与恢复",
    icon: "HardDrive",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("backup");
    },
  });
  return () => {
    removeCommand();
    removeSettings();
  };
}
