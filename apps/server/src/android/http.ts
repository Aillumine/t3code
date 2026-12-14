import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import { streamMediaFile, type OpenMediaFile } from "../assets/MediaFile.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import * as AndroidPreviewService from "./AndroidPreviewService.ts";
import type * as HandoffBackgrounds from "./HandoffBackgrounds.ts";

const workspaceErrors = {
  WorkspaceError: (error: AndroidPreviewService.WorkspaceError) =>
    failEnvironmentInternal("internal_error", error),
};
const backgroundErrors = {
  ...workspaceErrors,
  BackgroundError: (error: HandoffBackgrounds.BackgroundError) =>
    error.reason === "storage"
      ? failEnvironmentInternal("internal_error", error)
      : Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message })),
};
const readWorkspace = Effect.fn("androidPreview.readWorkspace")(function* () {
  const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
  yield* requireEnvironmentScope(AuthFilesystemReadScope);
  return session.sessionId;
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "androidPreview",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* AndroidPreviewService.AndroidPreviewService;
    return handlers
      .handle(
        "modules",
        Effect.fn("androidPreview.modules")(function* ({ endpoint, query }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* readWorkspace();
          return yield* service.modules(query.threadId).pipe(Effect.catchTags(workspaceErrors));
        }),
      )
      .handle(
        "list",
        Effect.fn("androidPreview.list")(function* ({ endpoint, query }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          const owner = yield* readWorkspace();
          yield* requireEnvironmentScope(AuthTerminalOperateScope);
          return yield* service
            .list(owner, query.threadId, query.module, query.refresh === "true")
            .pipe(Effect.catchTags(workspaceErrors));
        }),
      )
      .handle(
        "render",
        Effect.fn("androidPreview.render")(function* ({ endpoint, payload }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          const owner = yield* readWorkspace();
          yield* requireEnvironmentScope(AuthTerminalOperateScope);
          return yield* service.render(owner, payload).pipe(Effect.catchTags(workspaceErrors));
        }),
      )
      .handle(
        "job",
        Effect.fn("androidPreview.job")(function* ({ endpoint, params }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* service.job(session.sessionId, params.jobId);
        }),
      )
      .handle(
        "cancel",
        Effect.fn("androidPreview.cancel")(function* ({ endpoint, params }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthTerminalOperateScope);
          return yield* service.cancel(session.sessionId, params.jobId);
        }),
      )
      .handle(
        "release",
        Effect.fn("androidPreview.release")(function* ({ endpoint }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* requireEnvironmentScope(AuthTerminalOperateScope);
          return yield* service.release().pipe(
            Effect.catchTags({
              PreviewBusy: (error) =>
                Effect.fail(new EnvironmentHttpConflictError({ message: error.message })),
            }),
          );
        }),
      )
      .handle(
        "handoff",
        Effect.fn("androidPreview.handoff")(function* ({ endpoint }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* service.handoff();
        }),
      )
      .handle(
        "extractBackgrounds",
        Effect.fn("androidPreview.extractBackgrounds")(function* ({ endpoint, payload }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* readWorkspace();
          return yield* service
            .extractBackgrounds(payload)
            .pipe(Effect.catchTags({ BackgroundError: backgroundErrors.BackgroundError }));
        }),
      )
      .handle(
        "importDebugBackground",
        Effect.fn("androidPreview.importDebugBackground")(function* ({ endpoint, payload }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* readWorkspace();
          yield* requireEnvironmentScope(AuthFilesystemWriteScope);
          return yield* service
            .importDebugBackground(payload)
            .pipe(Effect.catchTags(backgroundErrors));
        }),
      )
      .handle(
        "listDebugBackgrounds",
        Effect.fn("androidPreview.listDebugBackgrounds")(function* ({ endpoint, query }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* readWorkspace();
          return yield* service
            .listDebugBackgrounds(query.threadId, query.module)
            .pipe(Effect.catchTags(backgroundErrors));
        }),
      )
      .handle(
        "removeDebugBackground",
        Effect.fn("androidPreview.removeDebugBackground")(function* ({ endpoint, payload }) {
          yield* annotateEnvironmentRequest(endpoint.identifier);
          yield* readWorkspace();
          yield* requireEnvironmentScope(AuthFilesystemWriteScope);
          return yield* service
            .removeDebugBackground(payload)
            .pipe(Effect.catchTags(backgroundErrors));
        }),
      );
  }),
);

function fileResponse(
  file: { media: OpenMediaFile; contentType: string } | null,
  handoff: boolean,
) {
  if (!file) return HttpServerResponse.empty({ status: 404 });
  const { media, contentType } = file;
  const headers = {
    "x-content-type-options": "nosniff",
    "cache-control": handoff ? "private, no-store" : "private, max-age=1800",
    ...(handoff && {
      "referrer-policy": "no-referrer",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
      ...((contentType === "text/html" || contentType === "image/svg+xml") && {
        "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-modals",
      }),
    }),
  };
  const stream = streamMediaFile(media, 0n, media.info.size);
  return stream
    ? HttpServerResponse.stream(stream, {
        headers,
        contentType,
        contentLength: Number(media.info.size),
      })
    : HttpServerResponse.empty({ headers });
}

const authenticate = Effect.fn("androidPreview.authenticate")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* auth.authenticateHttpRequest(request).pipe(
    Effect.mapError((error) =>
      HttpServerResponse.empty({
        status: EnvironmentAuth.isServerAuthCredentialError(error) ? 401 : 500,
      }),
    ),
  );
});

const artifact = HttpRouter.add(
  "GET",
  "/api/android-preview/artifacts/:renderId/:fileName",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const session = yield* authenticate(request);
    if (!session.scopes.includes(AuthOrchestrationReadScope))
      return HttpServerResponse.empty({ status: 403 });
    const { renderId, fileName } = yield* HttpRouter.params;
    const service = yield* AndroidPreviewService.AndroidPreviewService;
    return fileResponse(
      yield* service.artifact(session.sessionId, renderId ?? "", fileName ?? ""),
      false,
    );
  }).pipe(Effect.catch((response) => Effect.succeed(response))),
);

const handoffPrefix = "/api/android-preview/handoff/files/";
const handoff = HttpRouter.add(
  "GET",
  "/api/android-preview/handoff/files/:token/*",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const service = yield* AndroidPreviewService.AndroidPreviewService;
    // Keep the raw segments until validation. URL parsing normalizes encoded dot segments away.
    const raw = request.url.slice(handoffPrefix.length).split("?", 1)[0] ?? "";
    const slash = raw.indexOf("/");
    if (slash <= 0) return HttpServerResponse.empty({ status: 404 });
    return fileResponse(
      yield* service.handoffFile(raw.slice(0, slash), raw.slice(slash + 1)),
      true,
    );
  }),
  { redactedParams: ["token", "*"] },
);

const recordings = HttpRouter.add(
  "POST",
  "/api/android-preview/recordings",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const session = yield* authenticate(request);
    if (!session.scopes.includes(AuthOrchestrationOperateScope))
      return HttpServerResponse.empty({ status: 403 });
    const query = new URLSearchParams(request.url.split("?", 2)[1]);
    const service = yield* AndroidPreviewService.AndroidPreviewService;
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    if (incoming.socket) allowLongUpload(incoming);
    return yield* service
      .record({
        contentType: request.headers["content-type"] ?? "",
        length: request.headers["content-length"],
        name: query.get("name"),
        transcode: query.get("transcode"),
        body: request.stream,
      })
      .pipe(
        Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
        Effect.catchTags({
          RecordingError: (error) =>
            Effect.succeed(
              HttpServerResponse.text(error.message, {
                status: {
                  unsupported: 415,
                  too_large: 413,
                  invalid: 400,
                  storage: 500,
                  upload: 400,
                }[error.reason],
              }),
            ),
        }),
      );
  }).pipe(Effect.catch((response) => Effect.succeed(response))),
);

export const routeLayer = Layer.mergeAll(artifact, handoff, recordings);
