import {
  type DesktopTrafficCaptureAction,
  DesktopTrafficCaptureStateSchema,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeState = Schema.decodeEffect(Schema.fromJsonString(DesktopTrafficCaptureStateSchema));

export const runHelper = Effect.fn("desktop.trafficCapture.runHelper")(function* (
  home: string,
  action: DesktopTrafficCaptureAction | "startup",
  directory?: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const bin = path.join(home, ".local", "bin");
  const helper = path.join(bin, "t3-mitmscope");
  if (!(yield* fs.exists(helper))) return null;
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Finder may launch T3 without the shell PATH. Keep runtime credentials inside the helper.
  //
  // 从 Finder 启动时补齐 uv 的路径。运行凭据留在工具进程里，只向界面返回状态。
  const command = ChildProcess.make(helper, directory ? [action, directory] : [action], {
    stdin: "ignore",
    stderr: "ignore",
    env: {
      HOME: home,
      PATH: [
        bin,
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        env.PATH,
      ]
        .filter(Boolean)
        .join(":"),
    },
    extendEnv: true,
  });
  const output = yield* spawner.string(command).pipe(Effect.timeout("25 seconds"));
  return yield* decodeState(output);
});
