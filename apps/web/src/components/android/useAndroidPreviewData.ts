import type {
  AndroidPreviewDebugBackgroundList,
  AndroidPreviewHandoff,
  AndroidPreviewList,
  AndroidPreviewModules,
  AndroidPreviewRenderResult,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";

import {
  cancelAndroidJob,
  fetchAndroidArtifactBlob,
  fetchAndroidArtifactJson,
  fetchAndroidHandoff,
  fetchAndroidModules,
  fetchAndroidPreviewList,
  listAndroidDebugBackgrounds,
  startAndroidRender,
  waitForAndroidJob,
} from "./androidPreviewApi";
import { type AndroidComponentTree, decodeComponentTree } from "./androidPreviewAudit";
import { useAndroidPreviewStore } from "./androidPreviewStore";

export type AndroidLoad<T> =
  | { readonly status: "loading" }
  | { readonly status: "job"; readonly jobId: string; readonly startedAt: number }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly value: T };

interface Keyed<T> {
  readonly key: string;
  readonly load: AndroidLoad<T>;
}

const LOADING = { status: "loading" } as const;

export function useAndroidModules(environmentId: EnvironmentId, threadId: ThreadId) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<Keyed<AndroidPreviewModules> | null>(null);
  const key = `${environmentId}\u0000${threadId}\u0000${nonce}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the environment's Gradle modules over HTTP for this thread
  useEffect(() => {
    let live = true;
    void fetchAndroidModules(environmentId, threadId).then((result) => {
      if (!live) return;
      setState({
        key,
        load: result.ok
          ? { status: "ready", value: result.value }
          : { status: "error", message: result.message },
      });
    });
    return () => {
      live = false;
    };
  }, [environmentId, threadId, key]);
  return {
    load: state?.key === key ? state.load : LOADING,
    reload: () => setNonce((value) => value + 1),
  };
}

/** Lists `@Preview` functions, following the server's scan job when the cache is cold. */
export function useAndroidPreviewList(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  module: string | null,
) {
  const [request, setRequest] = useState({ nonce: 0, refresh: false });
  const [state, setState] = useState<Keyed<AndroidPreviewList> | null>(null);
  const key = `${environmentId}\u0000${threadId}\u0000${module}\u0000${request.nonce}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the environment's preview scan over HTTP while this module is shown
  useEffect(() => {
    if (module === null) return;
    const controller = new AbortController();
    const settle = (load: AndroidLoad<AndroidPreviewList>) => {
      if (!controller.signal.aborted) setState({ key, load });
    };
    void fetchAndroidPreviewList(environmentId, threadId, module, request.refresh).then(
      async (result) => {
        if (!result.ok) return settle({ status: "error", message: result.message });
        const response = result.value;
        if (response.state === "completed") {
          return settle({ status: "ready", value: response.result });
        }
        settle({ status: "job", jobId: response.jobId, startedAt: Date.now() });
        const job = await waitForAndroidJob(environmentId, response.jobId, controller.signal);
        if (job === null) return;
        if (!job.ok) return settle({ status: "error", message: job.message });
        const settled = job.value;
        if (settled.state === "completed" && settled.kind === "list") {
          return settle({ status: "ready", value: settled.result });
        }
        if (settled.state === "failed") {
          return settle({ status: "error", message: settled.error.message });
        }
        settle({ status: "cancelled" });
      },
    );
    return () => controller.abort();
  }, [environmentId, threadId, module, request.refresh, key]);
  const load = module === null ? LOADING : state?.key === key ? state.load : LOADING;
  return {
    load,
    refresh: (rescan: boolean) =>
      setRequest((current) => ({ nonce: current.nonce + 1, refresh: rescan })),
    cancel: () => {
      if (load.status === "job") void cancelAndroidJob(environmentId, load.jobId);
    },
  };
}

/**
 * Renders one preview. A finished render is remembered for the session, so revisiting a preview
 * shows it at once; `rerender` asks the environment again. Leaving a preview cancels its job.
 */
export function useAndroidRender(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly module: string | null;
  readonly methodFqn: string | null;
  readonly renderKey: string;
}) {
  const { environmentId, threadId, module, methodFqn, renderKey } = input;
  const cached = useAndroidPreviewStore((store) => store.renders[renderKey]);
  const [forced, setForced] = useState<{
    renderKey: string;
    nonce: number;
    replaces: string | null;
  } | null>(null);
  const [state, setState] = useState<Keyed<AndroidPreviewRenderResult> | null>(null);
  // A forced render stays fresh until it lands in the session cache in place of what it replaces.
  const fresh = forced?.renderKey === renderKey && (cached?.renderId ?? null) === forced.replaces;
  const skip = module === null || methodFqn === null || (!fresh && cached !== undefined);
  const key = `${renderKey}\u0000${fresh ? forced.nonce : "cache"}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the environment's render job for the shown preview and cancels it when the preview changes or unmounts
  useEffect(() => {
    if (skip || module === null || methodFqn === null) return;
    const controller = new AbortController();
    let jobId: string | null = null;
    const settle = (load: AndroidLoad<AndroidPreviewRenderResult>) => {
      if (!controller.signal.aborted) setState({ key, load });
    };
    void startAndroidRender(environmentId, { threadId, module, methodFqns: [methodFqn] }).then(
      async (started) => {
        if (!started.ok) return settle({ status: "error", message: started.message });
        if (controller.signal.aborted) {
          void cancelAndroidJob(environmentId, started.value.jobId);
          return;
        }
        jobId = started.value.jobId;
        settle({ status: "job", jobId, startedAt: Date.now() });
        const job = await waitForAndroidJob(environmentId, jobId, controller.signal);
        if (job === null) return;
        jobId = null;
        if (!job.ok) return settle({ status: "error", message: job.message });
        const settled = job.value;
        if (settled.state === "completed" && settled.kind === "render") {
          useAndroidPreviewStore.getState().rememberRender(renderKey, settled.result);
          return settle({ status: "ready", value: settled.result });
        }
        if (settled.state === "failed") {
          return settle({ status: "error", message: settled.error.message });
        }
        settle({ status: "cancelled" });
      },
    );
    return () => {
      controller.abort();
      if (jobId !== null) void cancelAndroidJob(environmentId, jobId);
    };
  }, [environmentId, threadId, module, methodFqn, renderKey, skip, key]);
  const load: AndroidLoad<AndroidPreviewRenderResult> =
    module === null || methodFqn === null
      ? LOADING
      : !fresh && cached !== undefined
        ? { status: "ready", value: cached }
        : state?.key === key
          ? state.load
          : LOADING;
  return {
    load,
    rerender: () =>
      setForced((current) => ({
        renderKey,
        nonce: (current?.nonce ?? 0) + 1,
        replaces: cached?.renderId ?? null,
      })),
    cancel: () => {
      if (load.status === "job") void cancelAndroidJob(environmentId, load.jobId);
    },
  };
}

/** The rendered PNG as an object URL, revoked when it changes or unmounts. */
export function useAndroidArtifactImage(environmentId: EnvironmentId, path: string | undefined) {
  const [state, setState] = useState<Keyed<string> | null>(null);
  const key = `${environmentId}\u0000${path}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds an authenticated artifact download as an object URL until the image changes or unmounts
  useEffect(() => {
    if (path === undefined) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    void fetchAndroidArtifactBlob(environmentId, path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setState({ key, load: { status: "error", message: result.message } });
        return;
      }
      objectUrl = URL.createObjectURL(result.value);
      setState({ key, load: { status: "ready", value: objectUrl } });
    });
    return () => {
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [environmentId, path, key]);
  if (path === undefined) return null;
  return state?.key === key ? state.load : LOADING;
}

export function useAndroidComponentTree(environmentId: EnvironmentId, path: string | undefined) {
  const [state, setState] = useState<Keyed<AndroidComponentTree> | null>(null);
  const key = `${environmentId}\u0000${path}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads the authenticated component tree artifact for the shown render
  useEffect(() => {
    if (path === undefined) return;
    const controller = new AbortController();
    void fetchAndroidArtifactJson(environmentId, path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      const tree = result.ok ? decodeComponentTree(result.value) : null;
      setState({
        key,
        load:
          tree !== null
            ? { status: "ready", value: tree }
            : { status: "error", message: result.ok ? "" : result.message },
      });
    });
    return () => controller.abort();
  }, [environmentId, path, key]);
  if (path === undefined) return null;
  return state?.key === key ? state.load : LOADING;
}

export function useAndroidHandoff(environmentId: EnvironmentId, enabled: boolean) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<Keyed<{
    handoff: AndroidPreviewHandoff;
    origin: string;
  }> | null>(null);
  const key = `${environmentId}\u0000${nonce}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the environment's design handoff demos over HTTP while a comparison is shown
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void fetchAndroidHandoff(environmentId).then((result) => {
      if (!live) return;
      setState({
        key,
        load: result.ok
          ? { status: "ready", value: result.value }
          : { status: "error", message: result.message },
      });
    });
    return () => {
      live = false;
    };
  }, [environmentId, enabled, key]);
  return {
    load: state?.key === key ? state.load : LOADING,
    reload: () => setNonce((value) => value + 1),
  };
}

/** The module's imported `src/debug` drawables; `reload` reads them again after a change. */
export function useAndroidDebugBackgrounds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  module: string | null,
) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<
    (Keyed<AndroidPreviewDebugBackgroundList> & { readonly scope: string }) | null
  >(null);
  const scope = `${environmentId}\u0000${threadId}\u0000${module}`;
  const key = `${scope}\u0000${nonce}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the module's debug drawables from the environment over HTTP
  useEffect(() => {
    if (module === null) return;
    let live = true;
    void listAndroidDebugBackgrounds(environmentId, threadId, module).then((result) => {
      if (!live) return;
      setState({
        key,
        scope,
        load: result.ok
          ? { status: "ready", value: result.value }
          : { status: "error", message: result.message },
      });
    });
    return () => {
      live = false;
    };
  }, [environmentId, threadId, module, scope, key]);
  return {
    // A reload keeps showing the module's last list until the new one arrives.
    load: module === null || state?.scope !== scope ? LOADING : state.load,
    reload: () => setNonce((value) => value + 1),
  };
}

/** Whole seconds since `startedAt`, ticking once a second while it is set. */
export function useElapsedSeconds(startedAt: number | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a one-second timer for the running job's elapsed time
  useEffect(() => {
    if (startedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1_000));
}
