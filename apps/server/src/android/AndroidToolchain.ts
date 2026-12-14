import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";

export const discover = Effect.fn("AndroidToolchain.discover")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const resolve = yield* SpawnExecutableResolution;
  const executable = (command: string) =>
    Effect.promise(async () => resolve(command, platform, env));
  const directory = (value: string | undefined) =>
    value && path.isAbsolute(value)
      ? fs.stat(value).pipe(
          Effect.map((info) => (info.type === "Directory" ? value : undefined)),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;
  const android =
    (yield* executable("android")) ?? (yield* executable(path.join(home, ".local/bin/android")));
  const ffmpeg = yield* executable("ffmpeg");
  const jdk = (value: string | undefined) =>
    value && path.isAbsolute(value)
      ? executable(path.join(value, "bin/java")).pipe(
          Effect.map((java) => (java ? value : undefined)),
        )
      : Effect.undefined;
  let java =
    (yield* jdk(env.JAVA_HOME)) ??
    (yield* jdk("/Applications/Android Studio.app/Contents/jbr/Contents/Home"));
  if (!java && platform === "darwin") {
    const found = yield* runner
      .run({ command: "/usr/libexec/java_home", args: [], timeout: "3 seconds" })
      .pipe(Effect.orElseSucceed(() => null));
    if (found?.code === 0) java = yield* jdk(found.stdout.trim());
  }
  const sdk =
    (yield* directory(env.ANDROID_HOME)) ??
    (yield* directory(env.ANDROID_SDK_ROOT)) ??
    (yield* directory(path.join(home, "Library/Android/sdk")));
  return {
    android,
    ffmpeg,
    env: {
      CI: "true",
      ...(java && { JAVA_HOME: java }),
      ...(sdk && { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk }),
    },
    status: { android: !!android, ffmpeg: !!ffmpeg, jdk: !!java, sdk: !!sdk },
  };
});
