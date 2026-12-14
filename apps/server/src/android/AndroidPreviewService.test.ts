import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AndroidPreviewService from "./AndroidPreviewService.ts";

const threadId = ThreadId.make("android");
const request = { threadId, module: ":app", methodFqns: ["demo.ScreenKt.Card"] };
const output = (result: unknown, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout: JSON.stringify(result),
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const harness = Effect.fn("androidPreview.test")(function* (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const write = Effect.fn("androidPreview.fixture")(function* (file: string, content: string) {
    const target = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  });
  yield* write(
    "settings.gradle.kts",
    'include(":app", ":lib")\nproject(":app").projectDir = file("mobile")\nincludeBuild("logic")',
  );
  yield* write(
    "build.gradle.kts",
    'plugins { id("com.android.application") version "8" apply false }',
  );
  yield* write(
    "lib/build.gradle",
    '// apply plugin: "com.android.application"\napply plugin: "com.android.library"',
  );
  yield* write("gradle/libs.versions.toml", '[plugins]\ncustom-app = { id = "demo.app" }');
  yield* write(
    "logic/convention/build.gradle.kts",
    'register("app") { id = libs.plugins.custom.app.get().pluginId\nimplementationClass = "demo.Plugin" }',
  );
  yield* write(
    "logic/convention/src/main/kotlin/Plugin.kt",
    'package demo\nclass Plugin { fun configure() { pluginManager.apply("com.android.application") } }',
  );
  yield* write("mobile/build.gradle.kts", "plugins { alias(libs.plugins.custom.app) }");
  yield* write("mobile/src/main/Screen.kt", "package demo\n@Preview\nfun Card() {}");
  const state = { git: true };
  const layer = AndroidPreviewService.layerWithWorkspace.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AndroidPreviewService.PreviewWorkspace, {
          workspace: () => Effect.succeed(root),
          contains: (cwd) => Effect.succeed(cwd === root),
          changes: () => Effect.succeed(state.git ? ["mobile\\src\\main\\Screen.kt"] : null),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(SpawnExecutableResolution, (command) => command),
        Layer.succeed(HostProcess.HomeDirectory, root),
        ServerConfig.layerTest(root, { prefix: "android-test-" }),
      ),
    ),
  );
  const service = Context.get(
    yield* Layer.build(layer),
    AndroidPreviewService.AndroidPreviewService,
  );
  return { service, fs, path, write, root, state };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("AndroidPreviewService", (it) => {
  it.effect(
    "coalesces a convention module scan across sessions while refreshing Git independently",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        let calls = 0;
        const { service, state } = yield* harness(() =>
          Effect.gen(function* () {
            calls++;
            yield* Deferred.await(gate);
            return output({
              success: true,
              previews: ["phone", "tablet"].map((name) => ({
                methodFqn: "demo.ScreenKt.Card",
                name,
              })),
            });
          }),
        );
        const modules = yield* service.modules(threadId);
        assert.deepEqual(modules.modules, [
          { id: ":app", relativeDir: "mobile", kind: "application" },
          { id: ":lib", relativeDir: "lib", kind: "library" },
        ]);
        const first = yield* service.list("a", threadId, ":app");
        const second = yield* service.list("b", threadId, ":app");
        assert(first.state !== "completed" && second.state !== "completed");
        assert.notEqual(first.jobId, second.jobId);
        assert.equal(
          (yield* Effect.flip(service.job("b", first.jobId)))._tag,
          "AndroidPreviewNotFound",
        );
        yield* service.cancel("a", first.jobId);
        yield* Deferred.succeed(gate, undefined);
        const done = yield* service.job("b", second.jobId, true);
        assert(done.state === "completed" && done.kind === "list");
        assert.equal(calls, 1);
        assert.deepEqual(done.result.changedFiles, ["mobile/src/main/Screen.kt"]);
        assert.equal(new Set(done.result.previews.map((p) => p.id)).size, 2);
        assert(done.result.previews.every((p) => p.changed && p.sourceLine === 3));
        state.git = false;
        const cached = yield* service.list("b", threadId, ":app");
        assert(cached.state === "completed" && cached.result.cached && !cached.result.gitAvailable);
        assert(cached.result.previews.every((p) => !p.changed));
        yield* TestClock.adjust("60 seconds");
        assert.notEqual((yield* service.list("a", threadId, ":app")).state, "completed");
      }),
  );

  it.effect(
    "bounds the queue, interrupts a running process and removes its output before release",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string>();
        const { service, fs } = yield* harness((input) =>
          Effect.gen(function* () {
            if (input.args[1] === "release") return output({});
            yield* Deferred.succeed(started, input.args[input.args.indexOf("--output") + 1] ?? "");
            return yield* Effect.never;
          }),
        );
        const first = yield* service.render("a", request);
        const directory = yield* Deferred.await(started);
        const queued = yield* Effect.forEach(Array.from({ length: 7 }), () =>
          service.render("a", request),
        );
        assert.equal(
          (yield* Effect.flip(service.render("a", request)))._tag,
          "AndroidPreviewQueueFull",
        );
        assert.equal((yield* Effect.flip(service.release()))._tag, "PreviewBusy");
        assert.equal(
          (yield* Effect.flip(service.cancel("b", first.jobId)))._tag,
          "AndroidPreviewNotFound",
        );
        for (const job of queued) yield* service.cancel("a", job.jobId);
        yield* service.cancel("a", first.jobId);
        assert.equal((yield* service.job("a", first.jobId)).state, "cancelled");
        assert.isFalse(yield* fs.exists(directory));
        assert((yield* service.release()).released);
      }),
  );

  it.effect("keeps mixed render output session-bound and rejects missing or invalid images", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { service } = yield* harness((input) =>
        Effect.gen(function* () {
          const dir = input.args[input.args.indexOf("--output") + 1]!;
          const imagePath = path.join(dir, "card.png");
          const componentTreePath = path.join(dir, "tree.json");
          yield* fs.writeFile(
            imagePath,
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
              "base64",
            ),
          );
          yield* fs.writeFileString(
            componentTreePath,
            '{"components":[{"sourceLocation":{"fileName":"Screen.kt"}}],"densityDpi":420}',
          );
          const issue = {
            severity: "ERROR",
            status: "SUCCESS",
            message: "<b>failed</b>",
            stackTrace: "a".repeat(20000),
            problems: [{ html: "secret" }],
          };
          return output(
            {
              success: false,
              results: [
                {
                  previewId: "card",
                  methodFqn: "demo.ScreenKt.Card",
                  imagePath,
                  componentTreePath,
                  issues: [issue],
                },
                {
                  previewId: "bad",
                  methodFqn: "demo.ScreenKt.Card",
                  imagePath: path.join(dir, "missing.png"),
                  issues: [issue],
                },
              ],
            },
            1,
          );
        }).pipe(Effect.orDie),
      );
      const pending = yield* service.render("a", request);
      const done = yield* service.job("a", pending.jobId, true);
      assert(done.state === "completed" && done.kind === "render");
      const { renderId, results, sourceFileMap } = done.result;
      assert.deepEqual(
        results.map((r) => r.status),
        ["partial", "error"],
      );
      assert.equal(sourceFileMap["Screen.kt"], "mobile/src/main/Screen.kt");
      const issue = results[0]?.issues[0];
      assert(
        issue &&
          !("problems" in issue) &&
          issue.message === "failed" &&
          issue.stackTrace?.length === 16384,
      );
      const name = results[0]!.imageUrl!.split("/").at(-1)!;
      assert.isNull(yield* service.artifact("b", renderId, name));
      const opened = yield* service.artifact("a", renderId, name);
      assert(opened);
      yield* TestClock.adjust("30 minutes");
      assert.isNull(yield* service.artifact("a", renderId, name));
      assert((yield* Effect.promise(() => opened.media.handle.stat())).isFile());
    }),
  );

  it.effect("restricts handoff access to an unexpired demo directory", () =>
    Effect.gen(function* () {
      const { service, write, fs, path, root } = yield* harness(() =>
        Effect.die("unexpected process"),
      );
      const base = "Documents/workspace/design-handoff/android/current/";
      yield* write(base + "demo/sub/index.html", "demo");
      yield* write(base + "demo/css/main.css", "style");
      yield* write(base + "demo/.private.js", "hidden");
      yield* write(base + "demo/notes.txt", "excluded");
      yield* write(base + "other/script.js", "outside");
      yield* fs.symlink(
        path.join(root, base, "other/script.js"),
        path.join(root, base, "demo/link.js"),
      );
      const handoff = yield* service.handoff();
      const token = handoff.demos[0]!.url.split("/")[5]!;
      assert(yield* service.handoffFile(token, "css/main.css"));
      for (const file of [
        "../other/script.js",
        "%2e%2e/other/script.js",
        "%2Fother/script.js",
        ".private.js",
        "notes.txt",
        "link.js",
        "%xx",
      ]) {
        assert.isNull(yield* service.handoffFile(token, file));
      }
      yield* TestClock.adjust("2 hours");
      assert.isNull(yield* service.handoffFile(token, "css/main.css"));
    }),
  );

  it.effect(
    "preserves the original if conversion fails and rejects oversized streamed bodies",
    () =>
      Effect.gen(function* () {
        const { service, fs } = yield* harness(() => Effect.succeed(output({}, 1)));
        const input = {
          name: "demo",
          length: undefined,
          contentType: "video/webm; codecs=vp9",
          transcode: "auto",
          body: Stream.make(Buffer.from("original")),
        };
        const saved = yield* service.record(input);
        assert.equal(yield* fs.readFileString(saved.path), "original");
        assert(!saved.transcoded && saved.warnings.length === 1);
        const chunk = new Uint8Array(1024 * 1024);
        const oversized = Stream.fromIterable(Array.from({ length: 201 }, () => chunk));
        const error = yield* Effect.flip(service.record({ ...input, body: oversized }));
        assert.equal(error.reason, "too_large");
        assert.deepEqual(yield* fs.readDirectory(saved.directory), [saved.fileName]);
      }),
  );
});
