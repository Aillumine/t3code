import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  type AndroidPreviewDeleteDebugBackgroundRequest,
  type AndroidPreviewExtractBackgroundsRequest,
  type AndroidPreviewExtractedBackgrounds,
  type AndroidPreviewHandoff,
  type AndroidPreviewImportDebugBackgroundRequest,
  type AndroidPreviewJob,
  AndroidPreviewRecording,
  type AndroidPreviewRenderRequest,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export type AndroidPreviewResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

type ConnectedRequest<A, E, R> = Omit<
  Parameters<typeof executeConnectedEnvironmentHttpRequest<"androidPreview", A, E, R>>[0],
  "group" | "timeoutMs"
>;

const REQUEST_TIMEOUT_MS = 30_000;
// Recordings run up to ten minutes, so their upload outlasts the default request timeout.
const RECORDING_UPLOAD_TIMEOUT_MS = 120_000;
const JOB_POLL_INTERVAL_MS = 1_000;
// A cold renderer downloads ~279 MB before its first frame; past this the job is stuck.
const JOB_POLL_LIMIT = 20 * 60;
const ARTIFACT_PATH = /^\/api\/android-preview\/artifacts\/[\w-]+\/\d+\.(?:png|json)$/;

function messageOf(cause: unknown): string {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const { message } = cause;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(cause);
}

/** Runs on the thread's environment with this client's own credentials: cookie, bearer or DPoP. */
function run<A, E>(
  environmentId: EnvironmentId,
  input: ConnectedRequest<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<AndroidPreviewResult<A>> {
  const request = Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...input,
        group: "androidPreview",
        timeoutMs,
      }),
    ),
  );
  return Effect.runPromiseExit(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) => Effect.provide(request, context)),
    ),
    signal === undefined ? undefined : { signal },
  ).then((exit) =>
    Exit.isSuccess(exit)
      ? { ok: true, value: exit.value }
      : { ok: false, message: messageOf(Cause.squash(exit.cause)) },
  );
}

export const fetchAndroidModules = (environmentId: EnvironmentId, threadId: ThreadId) =>
  run(environmentId, {
    method: "GET",
    url: (urls) => urls.modules({ query: { threadId } }),
    request: ({ client, headers }) => client.modules({ headers, query: { threadId } }),
  });

export function fetchAndroidPreviewList(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  module: string,
  refresh: boolean,
) {
  const query = { threadId, module, refresh: refresh ? ("true" as const) : ("false" as const) };
  return run(environmentId, {
    method: "GET",
    url: (urls) => urls.list({ query }),
    request: ({ client, headers }) => client.list({ headers, query }),
  });
}

export const startAndroidRender = (
  environmentId: EnvironmentId,
  payload: AndroidPreviewRenderRequest,
) =>
  run(environmentId, {
    method: "POST",
    url: (urls) => urls.render(),
    request: ({ client, headers }) => client.render({ headers, payload }),
  });

const fetchAndroidJob = (environmentId: EnvironmentId, jobId: string) =>
  run(environmentId, {
    method: "GET",
    url: (urls) => urls.job({ params: { jobId } }),
    request: ({ client, headers }) => client.job({ headers, params: { jobId } }),
  });

export const cancelAndroidJob = (environmentId: EnvironmentId, jobId: string) =>
  run(environmentId, {
    method: "POST",
    url: (urls) => urls.cancel({ params: { jobId } }),
    request: ({ client, headers }) => client.cancel({ headers, params: { jobId } }),
  });

export const releaseAndroidRenderer = (environmentId: EnvironmentId) =>
  run(environmentId, {
    method: "POST",
    url: (urls) => urls.release(),
    request: ({ client, headers }) => client.release({ headers }),
  });

/** The demo list, with the origin its relative `url`s resolve against. */
export function fetchAndroidHandoff(
  environmentId: EnvironmentId,
): Promise<AndroidPreviewResult<{ handoff: AndroidPreviewHandoff; origin: string }>> {
  let origin = "";
  return run(environmentId, {
    method: "GET",
    url: (urls) => {
      const url = urls.handoff();
      origin = new URL(url).origin;
      return url;
    },
    request: ({ client, headers }) => client.handoff({ headers }),
  }).then((result) =>
    result.ok ? { ok: true, value: { handoff: result.value, origin } } : result,
  );
}

/** Background candidates from an H5 page, with the origin a demo's relative `previewUrl`s resolve against. */
export function extractAndroidHandoffBackgrounds(
  environmentId: EnvironmentId,
  payload: AndroidPreviewExtractBackgroundsRequest,
): Promise<
  AndroidPreviewResult<{ extracted: AndroidPreviewExtractedBackgrounds; origin: string }>
> {
  let origin = "";
  return run(
    environmentId,
    {
      method: "POST",
      url: (urls) => {
        const url = urls.extractBackgrounds();
        origin = new URL(url).origin;
        return url;
      },
      request: ({ client, headers }) => client.extractBackgrounds({ headers, payload }),
    },
    undefined,
    60_000,
  ).then((result) =>
    result.ok ? { ok: true, value: { extracted: result.value, origin } } : result,
  );
}

export const importAndroidDebugBackground = (
  environmentId: EnvironmentId,
  payload: AndroidPreviewImportDebugBackgroundRequest,
) =>
  run(
    environmentId,
    {
      method: "POST",
      url: (urls) => urls.importDebugBackground(),
      request: ({ client, headers }) => client.importDebugBackground({ headers, payload }),
    },
    undefined,
    200_000,
  );

export function listAndroidDebugBackgrounds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  module: string,
) {
  const query = { threadId, module };
  return run(environmentId, {
    method: "GET",
    url: (urls) => urls.listDebugBackgrounds({ query }),
    request: ({ client, headers }) => client.listDebugBackgrounds({ headers, query }),
  });
}

export const removeAndroidDebugBackground = (
  environmentId: EnvironmentId,
  payload: AndroidPreviewDeleteDebugBackgroundRequest,
) =>
  run(environmentId, {
    method: "POST",
    url: (urls) => urls.removeDebugBackground(),
    request: ({ client, headers }) => client.removeDebugBackground({ headers, payload }),
  });

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** Polls once a second until the job settles; resolves null when `signal` aborts first. */
export async function waitForAndroidJob(
  environmentId: EnvironmentId,
  jobId: string,
  signal: AbortSignal,
): Promise<AndroidPreviewResult<AndroidPreviewJob> | null> {
  for (let attempt = 0; attempt < JOB_POLL_LIMIT; attempt += 1) {
    await delay(JOB_POLL_INTERVAL_MS, signal);
    if (signal.aborted) return null;
    const result = await fetchAndroidJob(environmentId, jobId);
    if (signal.aborted) return null;
    if (!result.ok) return result;
    if (result.value.state !== "queued" && result.value.state !== "running") return result;
  }
  return { ok: false, message: m(msg("The Android preview job did not finish in time.")) };
}

/**
 * Artifacts sit outside the typed API, so this signs a plain GET with the same credentials:
 * cookies for the page's own environment, bearer or a fresh DPoP proof for the rest.
 */
function fetchAndroidArtifact<A>(
  environmentId: EnvironmentId,
  path: string,
  read: (
    response: HttpClientResponse.HttpClientResponse,
  ) => Effect.Effect<A, HttpClientError.HttpClientError>,
  signal: AbortSignal,
): Promise<AndroidPreviewResult<A>> {
  if (!ARTIFACT_PATH.test(path)) {
    return Promise.resolve({
      ok: false,
      message: m(msg`Unexpected preview artifact path ${{ path }}`),
    });
  }
  let target = "";
  type ArtifactResponse = { readonly status: number; readonly body: A | null };
  const request = (
    headers: Readonly<Record<string, string>>,
  ): Effect.Effect<ArtifactResponse, HttpClientError.HttpClientError, HttpClient.HttpClient> =>
    HttpClient.get(target, { headers }).pipe(
      Effect.flatMap((response): Effect.Effect<ArtifactResponse, HttpClientError.HttpClientError> =>
        response.status >= 200 && response.status < 300
          ? Effect.map(read(response), (body) => ({ status: response.status, body }))
          : Effect.succeed({ status: response.status, body: null }),
      ),
    );
  return run(
    environmentId,
    {
      method: "GET",
      url: (urls) => {
        target = new URL(path, urls.handoff()).toString();
        return target;
      },
      request: ({ headers }) =>
        request({
          ...(headers.authorization === undefined ? {} : { authorization: headers.authorization }),
          ...(headers.dpop === undefined ? {} : { dpop: headers.dpop }),
        }),
      isUnauthorizedResponse: (response) => response.status === 401,
    },
    signal,
  ).then((result) => {
    if (!result.ok) return result;
    const { status, body } = result.value;
    return body === null
      ? { ok: false, message: m(msg`The preview artifact returned HTTP ${{ status }}.`) }
      : { ok: true, value: body };
  });
}

export const fetchAndroidArtifactBlob = (
  environmentId: EnvironmentId,
  path: string,
  signal: AbortSignal,
) =>
  fetchAndroidArtifact(
    environmentId,
    path,
    (response) =>
      Effect.map(
        response.arrayBuffer,
        (buffer) => new Blob([buffer], { type: response.headers["content-type"] ?? "image/png" }),
      ),
    signal,
  );

export const fetchAndroidArtifactJson = (
  environmentId: EnvironmentId,
  path: string,
  signal: AbortSignal,
) => fetchAndroidArtifact(environmentId, path, (response) => response.json, signal);

/**
 * Saves a comparison recording on the environment, which converts it to MP4 when it has ffmpeg.
 * Like artifacts, the route sits outside the typed API and is signed the same way.
 */
export async function uploadAndroidRecording(
  environmentId: EnvironmentId,
  input: { readonly blob: Blob; readonly mimeType: string; readonly name: string },
): Promise<AndroidPreviewResult<AndroidPreviewRecording>> {
  const body = new Uint8Array(await input.blob.arrayBuffer());
  const query = new URLSearchParams({ name: input.name, transcode: "auto" });
  let target = "";
  type UploadResponse =
    | { readonly status: number; readonly saved: AndroidPreviewRecording }
    | { readonly status: number; readonly saved: null; readonly message: string };
  const request = (headers: Readonly<Record<string, string>>) =>
    HttpClient.execute(
      HttpClientRequest.post(target).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyUint8Array(body, input.mimeType),
      ),
    ).pipe(
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? Effect.map(
              HttpClientResponse.schemaBodyJson(AndroidPreviewRecording)(response),
              (saved): UploadResponse => ({ status: response.status, saved }),
            )
          : Effect.map(response.text, (message): UploadResponse => ({
              status: response.status,
              saved: null,
              message,
            })),
      ),
    );
  const result = await run(
    environmentId,
    {
      method: "POST",
      url: (urls) => {
        target = new URL(`/api/android-preview/recordings?${query}`, urls.handoff()).toString();
        return target;
      },
      request: ({ headers }) =>
        request({
          "content-type": input.mimeType,
          ...(headers.authorization === undefined ? {} : { authorization: headers.authorization }),
          ...(headers.dpop === undefined ? {} : { dpop: headers.dpop }),
        }),
      isUnauthorizedResponse: (response) => response.status === 401,
    },
    undefined,
    RECORDING_UPLOAD_TIMEOUT_MS,
  );
  if (!result.ok) return result;
  const response = result.value;
  if (response.saved !== null) return { ok: true, value: response.saved };
  const status = response.status;
  return {
    ok: false,
    message: response.message.trim() || m(msg`Saving the recording returned HTTP ${{ status }}.`),
  };
}
