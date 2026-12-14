import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AndroidPreviewNotFound, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Response from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DesignHandoff from "./DesignHandoff.ts";
import * as HandoffBackgrounds from "./HandoffBackgrounds.ts";

const threadId = ThreadId.make("android");
const target = { threadId, module: ":app" };
const demo = { kind: "demo", demoId: "MAX_2.0/chat/chat.html" } as const;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const layers = Layer.merge(NodeServices.layer, NodeCrypto.layer);

const fixture = Effect.fn("HandoffBackgrounds.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const base = path.join(root, "Documents/workspace/design-handoff/android/current/MAX_2.0");
  const app = path.join(root, "mobile");
  yield* fs.makeDirectory(path.join(base, "chat"), { recursive: true });
  yield* fs.makeDirectory(path.join(base, "assets"));
  yield* fs.makeDirectory(app);
  yield* fs.writeFileString(
    path.join(root, "settings.gradle.kts"),
    'include(":app")\nproject(":app").projectDir = file("mobile")',
  );
  yield* fs.writeFileString(
    path.join(app, "build.gradle.kts"),
    'plugins { id("com.android.application") }',
  );
  yield* fs.writeFileString(
    path.join(base, "chat/chat.html"),
    '<link rel="stylesheet" href="../assets/main.css"><script src="chat.js"></script>',
  );
  yield* fs.writeFileString(
    path.join(base, "assets/main.css"),
    '.page { background: center url("chat-bg.png?v=1") }',
  );
  yield* fs.writeFileString(path.join(base, "chat/chat.js"), 'const next = "../assets/alt.webp";');
  yield* fs.writeFile(path.join(base, "assets/chat-bg.png"), png);
  const grants = yield* DesignHandoff.grants.pipe(
    Effect.provideService(HostProcess.HomeDirectory, root),
  );
  const service = yield* HandoffBackgrounds.make(
    (id) => (id === threadId ? Effect.succeed(root) : Effect.fail(new AndroidPreviewNotFound())),
    (dir) => Effect.succeed(dir === root),
    grants.demo,
  );
  const request = {
    ...target,
    resourceName: "  Chat--BG   ",
    source: { ...demo, relativePath: "assets/chat-bg.png" },
  };
  return { service, fs, path, root, app, base, grants, request };
});

it.live(
  "ranks a redirected prototype's preloaded hero first and resolves stylesheet assets against their own URL",
  () =>
    Effect.gen(function* () {
      const { service } = yield* fixture();
      const html = [
        "<title>Chat &amp; Friends</title>",
        '<img class="avatar" src="assets/avatar.jpeg"><img src="voice-icon.png">',
        '<link as="image" href="assets/ui/chat-bg-nova-v2.png?v=20260805" fetchpriority="high" rel="preload">',
        '<img class="hero" id="imgHero" src="assets/ui/chat-bg-nova-v2.png?v=20260805#view">',
        '<img class="stage" src="other.jpg"><img src="unused.svg?v=1">',
        "<style>main {background-image:url(../wallpaper.webp)}</style>",
        '<div style="background: red url(tile.png) center"></div>',
        '<link rel="stylesheet" href="../styles/main.css">',
        '<script src="skip.js"></script>',
      ].join("\n");
      yield* HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add("GET", "/start", Response.redirect("/chat/page")),
          HttpRouter.add("GET", "/chat/page", Response.text(html)),
          HttpRouter.add(
            "GET",
            "/styles/main.css",
            Response.text("body{background:url('page.jpg?q=1')}"),
          ),
          HttpRouter.add("GET", "/chat/skip.js", Response.text('const skip = "skip.jpg"')),
          HttpRouter.add("GET", "/chat/assets/ui/chat-bg-nova-v2.png", Response.uint8Array(png)),
          HttpRouter.add("GET", "/large", Response.text("x".repeat(4 * 1024 * 1024 + 1))),
          HttpRouter.add("GET", "/loop", Response.redirect("/loop")),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;
      const origin = "http://127.0.0.1:" + port;
      const result = yield* service.extractBackgrounds({ kind: "url", url: origin + "/start" });
      assert.equal(result.pageTitle, "Chat & Friends");
      const url = origin + "/chat/assets/ui/chat-bg-nova-v2.png?v=20260805";
      assert.deepEqual(result.candidates[0], {
        url,
        previewUrl: url,
        fileName: "chat-bg-nova-v2.png",
        suggestedName: "preview_handoff_chat_bg_nova_v2",
        kind: "preload",
        score: 145,
        reason: "preload (high priority)",
      });
      assert.deepEqual(
        result.candidates.map((item) => [item.kind, item.url.slice(origin.length)]),
        [
          ["preload", "/chat/assets/ui/chat-bg-nova-v2.png?v=20260805"],
          ["css-bg", "/wallpaper.webp"],
          ["css-bg", "/chat/tile.png"],
          ["css-bg", "/styles/page.jpg?q=1"],
          ["hero-img", "/chat/other.jpg"],
          ["img", "/chat/assets/avatar.jpeg"],
          ["img", "/chat/voice-icon.png"],
        ],
      );
      const imported = yield* service.importDebugBackground({
        ...target,
        resourceName: result.candidates[0]!.suggestedName,
        source: { kind: "url", url },
      });
      assert.equal(imported.drawableRef, "R.drawable.preview_handoff_chat_bg_nova_v2");
      for (const suffix of ["/large", "/loop"]) {
        const error = yield* Effect.flip(
          service.extractBackgrounds({ kind: "url", url: origin + suffix }),
        );
        assert(error._tag === "BackgroundError");
        assert.equal(error.reason, suffix === "/large" ? "limit" : "download");
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layers, NodeHttpServer.layerTest))),
);

it.layer(layers)("Handoff backgrounds", (it) => {
  it.effect(
    "derives the extension and dimensions from JPEG and WebP headers despite a PNG suffix",
    () =>
      Effect.gen(function* () {
        const { service, fs, path, base, request } = yield* fixture();
        for (const [header, extension, width, height] of [
          ["ffd8ffe000040000ffc0000b0801e0028001011100", "jpg", 640, 480],
          ["ffd8ffc2000b08012c019001011100", "jpg", 400, 300],
          ["524946461600000057454250565038200a0000001000009d012a8002e001", "webp", 640, 480],
          ["524946461600000057454250565038580a000000000000007f0200df0100", "webp", 640, 480],
        ] as const) {
          yield* fs.writeFile(
            path.join(base, request.source.relativePath),
            Buffer.from(header, "hex"),
          );
          const saved = yield* service.importDebugBackground(request);
          assert.equal(saved.fileName, "preview_handoff_chat_bg." + extension);
          assert.deepEqual([saved.width, saved.height], [width, height]);
        }
      }),
  );

  it.effect("uses demo grants and replaces only the matching debug drawable across formats", () =>
    Effect.gen(function* () {
      const { service, fs, path, root, base, app, grants, request } = yield* fixture();
      const result = yield* service.extractBackgrounds(demo);
      assert.deepEqual(
        result.candidates.map((item) => [item.kind, item.url]),
        [
          ["css-bg", "assets/chat-bg.png"],
          ["script", "assets/alt.webp"],
        ],
      );
      const first = result.candidates[0]!;
      assert.equal(first.previewUrl, result.sourceUrl.replace("chat/chat.html", first.url));
      const token = first.previewUrl.split("/")[5]!;
      assert(yield* grants.open(token, first.url));
      const directory = "mobile/src/debug/res/drawable-nodpi";
      assert.deepEqual(yield* service.listDebugBackgrounds(threadId, ":app"), {
        module: ":app",
        directoryRelativePath: directory,
        items: [],
      });
      assert.isFalse(yield* fs.exists(path.join(app, "src")));
      const saved = yield* service.importDebugBackground({
        ...request,
        source: { ...demo, relativePath: first.url },
      });
      assert.deepEqual(saved, {
        resourceName: "preview_handoff_chat_bg",
        fileName: "preview_handoff_chat_bg.png",
        relativePath: directory + "/preview_handoff_chat_bg.png",
        drawableRef: "R.drawable.preview_handoff_chat_bg",
        width: 1,
        height: 1,
        sizeBytes: png.length,
        mimeType: "image/png",
      });
      assert.deepEqual(Buffer.from(yield* fs.readFile(path.join(root, saved.relativePath))), png);
      const other = path.join(root, directory, "user.png");
      yield* fs.writeFile(other, png);
      const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
      yield* fs.writeFile(path.join(base, "assets/alt.webp"), webp);
      const replacement = yield* service.importDebugBackground({
        ...request,
        resourceName: saved.resourceName,
        source: { ...demo, relativePath: result.candidates[1]!.url },
      });
      assert.equal(replacement.fileName, "preview_handoff_chat_bg.webp");
      assert.equal(replacement.width, 1);
      assert.equal(replacement.height, 1);
      assert.isFalse(yield* fs.exists(path.join(root, saved.relativePath)));
      assert.deepEqual((yield* service.listDebugBackgrounds(threadId, ":app")).items, [
        replacement,
      ]);
      const remove = { ...target, fileName: replacement.fileName };
      assert.deepEqual(yield* service.removeDebugBackground(remove), { deleted: true });
      assert.deepEqual(yield* service.removeDebugBackground(remove), { deleted: false });
      assert.deepEqual(yield* fs.readDirectory(path.join(root, directory)), ["user.png"]);
      assert.deepEqual(yield* fs.readDirectory(path.join(app, "src")), ["debug"]);
    }),
  );

  it.effect(
    "rejects invalid images, unknown workspaces and modules, traversal and symlinked directories",
    () =>
      Effect.gen(function* () {
        const { service, fs, path, app, base, request } = yield* fixture();
        yield* fs.writeFileString(path.join(base, "invalid.png"), "<html>not a raster</html>");
        yield* fs.symlink(path.join(base, "assets/chat-bg.png"), path.join(base, "link.png"));
        for (const relativePath of ["invalid.png", "../other.png", "%2e%2e/out.png", "link.png"]) {
          const error = yield* Effect.flip(
            service.importDebugBackground({ ...request, source: { ...demo, relativePath } }),
          );
          if (relativePath === "link.png") assert.equal(error._tag, "AndroidPreviewNotFound");
          else {
            assert(error._tag === "BackgroundError");
            assert.equal(error.reason, relativePath === "invalid.png" ? "image" : "path");
          }
        }
        for (const override of [{ module: ":unknown" }, { threadId: ThreadId.make("unknown") }]) {
          assert.equal(
            (yield* Effect.flip(service.importDebugBackground({ ...request, ...override })))._tag,
            "AndroidPreviewNotFound",
          );
        }
        for (const fileName of [
          "user.png",
          "../preview_handoff_bg.png",
          "preview_handoff_x/../user.png",
        ]) {
          const error = yield* Effect.flip(service.removeDebugBackground({ ...target, fileName }));
          assert(error._tag === "BackgroundError" && error.reason === "path");
        }
        assert.isFalse(yield* fs.exists(path.join(app, "src")));
        const release = path.join(app, "src/release");
        yield* fs.makeDirectory(release, { recursive: true });
        yield* fs.symlink(release, path.join(app, "src/debug"));
        const error = yield* Effect.flip(service.importDebugBackground(request));
        assert(error._tag === "BackgroundError" && error.reason === "path");
        assert.deepEqual(yield* fs.readDirectory(release), []);
      }),
  );

  it.effect(
    "follows embedded same-origin HTML frames and ranks hero background above option thumbnails",
    () =>
      Effect.gen(function* () {
        const { service, fs, path, base } = yield* fixture();
        yield* fs.writeFileString(
          path.join(base, "index.html"),
          [
            "<title>Paragraph Image v2</title>",
            '<img src="assets/after.png">',
            '<script>frame.src = "chat/demo.html?" + params;</script>',
          ].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(base, "chat/demo.html"),
          [
            '<img class="hero" id="imgHero" src="../assets/character.png" fetchpriority="high">',
            '<button class="theme-background-tile"><img src="../assets/theme-background-option.png" alt="Background option"></button>',
          ].join("\n"),
        );
        const result = yield* service.extractBackgrounds({
          kind: "demo",
          demoId: "MAX_2.0/index.html",
        });
        assert.equal(result.pageTitle, "Paragraph Image v2");
        assert.deepEqual(
          result.candidates.map((item) => [item.fileName, item.score]),
          [
            ["character.png", 105],
            ["theme-background-option.png", 50],
            ["after.png", 25],
          ],
        );
      }),
  );

  it.effect("accelerates remote prototype URLs via local design-handoff mirrors", () =>
    Effect.gen(function* () {
      const { fs, path, root, grants } = yield* fixture();
      const shared = path.join(
        root,
        "Documents/workspace/design-handoff/shared-docs/current/chat-paragraph-image-v2",
      );
      yield* fs.makeDirectory(path.join(shared, "assets/ui"), { recursive: true });
      yield* fs.writeFileString(
        path.join(shared, "README.md"),
        "[Vercel](https://chat-paragraph-image-v2.vercel.app/)",
      );
      yield* fs.writeFileString(
        path.join(shared, "index.html"),
        '<title>Mirror Demo</title><script>frame.src = "chat.html?"</script>',
      );
      yield* fs.writeFileString(
        path.join(shared, "chat.html"),
        '<img class="hero" id="imgHero" src="assets/ui/character.png" fetchpriority="high">',
      );
      yield* fs.writeFile(path.join(shared, "assets/ui/character.png"), png);
      const mirrored = yield* HandoffBackgrounds.make(
        (id) =>
          id === threadId ? Effect.succeed(root) : Effect.fail(new AndroidPreviewNotFound()),
        (dir) => Effect.succeed(dir === root),
        grants.demo,
        grants.mirror,
      );
      const extracted = yield* mirrored.extractBackgrounds({
        kind: "url",
        url: "https://chat-paragraph-image-v2.vercel.app/",
      });
      assert.equal(extracted.sourceUrl, "https://chat-paragraph-image-v2.vercel.app/");
      assert.equal(
        extracted.candidates[0]?.url,
        "https://chat-paragraph-image-v2.vercel.app/assets/ui/character.png",
      );
      assert(extracted.candidates[0]?.previewUrl.startsWith("/api/android-preview/handoff/files/"));
      const imported = yield* mirrored.importDebugBackground({
        ...target,
        resourceName: "preview_handoff_character",
        source: { kind: "url", url: extracted.candidates[0]!.url },
      });
      assert.equal(imported.drawableRef, "R.drawable.preview_handoff_character");
      assert.equal(imported.sizeBytes, png.length);
    }),
  );
});
