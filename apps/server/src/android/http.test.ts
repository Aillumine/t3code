import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentHttpApi, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AndroidPreviewService from "./AndroidPreviewService.ts";
import * as AndroidPreviewHttp from "./http.ts";

class PreviewApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.androidPreview,
) {}

const routes = Layer.merge(
  HttpApiBuilder.layer(PreviewApi).pipe(
    Layer.provide(AndroidPreviewHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
  AndroidPreviewHttp.routeLayer,
).pipe(Layer.provide(HttpPlatform.layer), Layer.provide(Etag.layerWeak));

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const demo = path.join(root, "Documents/workspace/design-handoff/android/current/demo");
    yield* fs.makeDirectory(demo, { recursive: true });
    yield* fs.writeFileString(path.join(demo, "index.html"), "demo");
    yield* fs.writeFileString(path.join(demo, "invalid.png"), "not an image");
    yield* fs.writeFileString(
      path.join(root, "build.gradle.kts"),
      'plugins { id("com.android.application") }',
    );
    return Layer.merge(
      EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
      ),
      AndroidPreviewService.layerWithWorkspace.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(AndroidPreviewService.PreviewWorkspace, {
              workspace: () => Effect.succeed(root),
              contains: (cwd) => Effect.succeed(cwd === root),
              changes: () => Effect.succeed([]),
            }),
            Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.never }),
            Layer.succeed(SpawnExecutableResolution, (command) => command),
            Layer.succeed(HostProcess.HomeDirectory, root),
          ),
        ),
      ),
    ).pipe(Layer.provide(ServerConfig.layerTest(root, { prefix: "preview-http-" })));
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const setup = Effect.fn("androidPreview.httpTest")(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const reader = yield* auth.issueSession({ scopes: ["orchestration:read", "filesystem:read"] });
  const owner = yield* auth.issueSession();
  const service = yield* AndroidPreviewService.AndroidPreviewService;
  const route = yield* HttpRouter.toHttpEffect(routes);
  const send = (path: string, token?: string, method = "GET", body?: unknown) =>
    route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/api/android-preview/" + path, {
            method,
            headers: {
              ...(token && { authorization: "Bearer " + token }),
              ...(body !== undefined && { "content-type": "application/json" }),
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
          }),
        ),
      ),
      Effect.map((response) => HttpServerResponse.toWeb(response)),
    );
  return { send, service, reader, owner };
});

it.layer(layer)("Android preview HTTP", (it) => {
  it.effect(
    "requires both read scopes for backgrounds and write access for import and deletion",
    () =>
      Effect.gen(function* () {
        const { send, reader, owner } = yield* setup();
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const files = yield* auth.issueSession({ scopes: ["filesystem:read", "filesystem:write"] });
        const threads = yield* auth.issueSession({
          scopes: ["orchestration:read", "filesystem:write"],
        });
        const demo = { kind: "demo", demoId: "demo/index.html" };
        const target = { threadId: "t", module: ":" };
        const routes = [
          ["handoff/extract-backgrounds", "POST", demo, 200],
          ["debug-backgrounds?threadId=t&module=%3A", "GET", undefined, 200],
          [
            "debug-backgrounds/import",
            "POST",
            {
              ...target,
              resourceName: "test",
              source: { ...demo, relativePath: "invalid.png" },
            },
            400,
          ],
          [
            "debug-backgrounds/delete",
            "POST",
            { ...target, fileName: "preview_handoff_test.png" },
            200,
          ],
        ] as const;
        for (const [path, method, body, status] of routes) {
          assert.equal((yield* send(path, undefined, method, body)).status, 401, path);
          for (const session of [files, threads])
            assert.equal((yield* send(path, session.token, method, body)).status, 403, path);
          const write = path.startsWith("debug-backgrounds/");
          assert.equal(
            (yield* send(path, reader.token, method, body)).status,
            write ? 403 : 200,
            path,
          );
          assert.equal((yield* send(path, owner.token, method, body)).status, status, path);
        }
      }),
  );

  it.effect(
    "requires execution access for Gradle scans and preserves queue, busy and unknown-job statuses",
    () =>
      Effect.gen(function* () {
        const { send, service, reader, owner } = yield* setup();
        const query = "list?threadId=t&module=%3Aapp&refresh=true";
        assert.equal((yield* send(query)).status, 401);
        assert.equal((yield* send(query, reader.token)).status, 403);
        assert.equal((yield* send("jobs/other", reader.token)).status, 404);
        const jobs = yield* Effect.forEach(Array.from({ length: 8 }), () =>
          service.render(owner.sessionId, {
            threadId: ThreadId.make("t"),
            module: ":",
            methodFqns: ["demo.Card"],
          }),
        );
        assert.equal((yield* send(query, owner.token)).status, 429);
        assert.equal((yield* send("release", owner.token, "POST")).status, 409);
        for (const job of jobs) yield* service.cancel(owner.sessionId, job.jobId);
      }),
  );

  it.effect(
    "protects recordings and artifacts while serving sandboxed handoff pages without cookies",
    () =>
      Effect.gen(function* () {
        const { send, service, reader } = yield* setup();
        assert.equal((yield* send("artifacts/id/0.png")).status, 401);
        assert.equal((yield* send("artifacts/id/0.png", reader.token)).status, 404);
        assert.equal((yield* send("recordings", reader.token, "POST")).status, 403);
        const handoff = yield* service.handoff();
        const html = yield* send(handoff.demos[0]!.url.slice("/api/android-preview/".length));
        assert.equal(html.status, 200);
        assert.equal(
          html.headers.get("content-security-policy"),
          "sandbox allow-scripts allow-forms allow-popups allow-modals",
        );
        assert.equal(html.headers.get("access-control-allow-origin"), "*");
        assert.equal(html.headers.get("referrer-policy"), "no-referrer");
        assert.equal(yield* Effect.promise(() => html.text()), "demo");
        assert.equal((yield* send("handoff/files/bad/demo.html")).status, 404);
      }),
  );
});
