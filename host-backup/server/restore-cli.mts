import path from "node:path";
import { restoreSnapshot } from "./restore.mts";

const [home, directory, id, mode] = process.argv.slice(2);
if (!home || !directory || !id || !path.isAbsolute(home) || !path.isAbsolute(directory)) {
  console.error(
    "用法：node --experimental-strip-types restore-cli.mts <PASEO_HOME 绝对路径> <备份目录绝对路径> <备份编号>",
  );
  process.exitCode = 1;
} else {
  restoreSnapshot(
    path.resolve(home),
    path.resolve(directory),
    id,
    mode === "--wait" ? 900_000 : 0,
    () => {
      process.send?.("ready", () => {
        if (process.connected) process.disconnect?.();
      });
    },
  ).catch((error) => {
    console.error(String(error));
    process.exitCode = 1;
  });
}
