import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runHelper } from "./DesktopTrafficCapture.ts";

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "only launches an installed helper and keeps directory arguments and credentials isolated",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(home, ".local", "bin");
      const helper = path.join(dir, "t3-mitmscope");
      const folder = path.join(home, "My Captures $HOME");
      expect(yield* runHelper(home, "status")).toBeNull();
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(
        helper,
        `#!/bin/sh
printf '{"autoStart":true,"customDirectory":true,"directory":"%s","activeDirectory":null,"url":"http://127.0.0.1:18765","running":false,"token":"fixture"}' "$2"`,
      );
      yield* fs.chmod(helper, 0o700);
      const state = yield* runHelper(home, "directory", folder);
      expect(state?.directory).toBe(folder);
      expect(state).not.toHaveProperty("token");
      yield* fs.writeFileString(helper, "#!/bin/sh\necho invalid");
      expect(yield* Effect.isFailure(runHelper(home, "status"))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(NodeServices.layer),
    ),
);
