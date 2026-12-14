import {
  AndroidPreviewNotFound,
  AndroidPreviewQueueFull,
  type AndroidPreviewEntry,
  type AndroidPreviewModules,
  type AndroidPreviewJob,
  type AndroidPreviewList,
  type AndroidPreviewListResponse,
  type AndroidPreviewRenderRequest,
  type AndroidPreviewRenderResponse,
  type AndroidPreviewRenderResult,
  type AndroidPreviewHandoff,
  type AndroidPreviewRecording,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { OpenMediaFile } from "../assets/MediaFile.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as AndroidToolchain from "./AndroidToolchain.ts";
import * as DesignHandoff from "./DesignHandoff.ts";
import * as GradleModules from "./GradleModules.ts";
import * as HandoffBackgrounds from "./HandoffBackgrounds.ts";
import * as PreviewArtifacts from "./PreviewArtifacts.ts";
import * as Recordings from "./Recordings.ts";

export class PreviewBusy extends Schema.TaggedError<PreviewBusy>()("PreviewBusy", {}) {
  override get message() {
    return "Android preview jobs are active.";
  }
}
export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not resolve the Android workspace.";
  }
}
class PreviewFailure extends Schema.TaggedError<PreviewFailure>()("PreviewFailure", {
  code: Schema.Literals([
    "missing_cli",
    "timeout",
    "process",
    "list",
    "render",
    "output",
    "workspace",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return {
      missing_cli: "Android CLI was not found.",
      timeout: "Android preview timed out.",
      process: "Could not run Android CLI.",
      list: "Android preview listing failed.",
      render: "Android preview rendering failed.",
      output: "Invalid Android preview output.",
      workspace: "The Android workspace changed.",
    }[this.code];
  }
}

const decodeList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      previews: Schema.Array(
        Schema.Struct({
          methodFqn: Schema.String,
          name: Schema.optionalKey(Schema.String),
          previewParams: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        }),
      ),
    }),
  ),
);
type StartError = AndroidPreviewNotFound | WorkspaceError | AndroidPreviewQueueFull;
type Open = Effect.Effect<{ media: OpenMediaFile; contentType: string } | null, never, Scope.Scope>;
type Completed =
  | { kind: "list"; result: AndroidPreviewList }
  | { kind: "render"; result: AndroidPreviewRenderResult };
interface Work {
  key?: string;
  fiber?: Fiber.Fiber<void>;
  running: boolean;
  handles: Set<string>;
}
interface Job {
  owner: string;
  value: AndroidPreviewJob;
  work: Work | null;
  expires: number;
}

export class AndroidPreviewService extends Context.Service<
  AndroidPreviewService,
  Effect.Success<ReturnType<typeof HandoffBackgrounds.make>> & {
    readonly modules: (
      threadId: ThreadId,
    ) => Effect.Effect<AndroidPreviewModules, WorkspaceError | AndroidPreviewNotFound>;
    readonly list: (
      owner: string,
      threadId: ThreadId,
      module: string,
      refresh?: boolean,
    ) => Effect.Effect<AndroidPreviewListResponse, StartError>;
    readonly render: (
      owner: string,
      request: AndroidPreviewRenderRequest,
    ) => Effect.Effect<AndroidPreviewRenderResponse, StartError>;
    readonly job: (
      owner: string,
      id: string,
      wait?: boolean,
    ) => Effect.Effect<AndroidPreviewJob, AndroidPreviewNotFound>;
    readonly cancel: (
      owner: string,
      id: string,
    ) => Effect.Effect<{ cancelled: boolean }, AndroidPreviewNotFound>;
    readonly release: () => Effect.Effect<{ released: boolean }, PreviewBusy>;
    readonly artifact: (owner: string, id: string, name: string) => Open;
    readonly handoff: () => Effect.Effect<AndroidPreviewHandoff>;
    readonly handoffFile: (token: string, path: string) => Open;
    readonly record: (
      input: Recordings.Upload,
    ) => Effect.Effect<AndroidPreviewRecording, Recordings.RecordingError>;
  }
>()("t3/android/AndroidPreviewService") {}

export class PreviewWorkspace extends Context.Service<
  PreviewWorkspace,
  {
    readonly workspace: (
      threadId: ThreadId,
    ) => Effect.Effect<string, WorkspaceError | AndroidPreviewNotFound>;
    readonly contains: (root: string) => Effect.Effect<boolean>;
    readonly changes: (root: string) => Effect.Effect<readonly string[] | null>;
  }
>()("t3/android/AndroidPreviewService/PreviewWorkspace") {}

const layerWorkspace = Layer.effect(
  PreviewWorkspace,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const known = yield* KnownWorkspaces.KnownWorkspaces;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const workspace = Effect.fn("AndroidPreviewService.workspace")(function* (threadId: ThreadId) {
      const thread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new WorkspaceError({ cause })));
      if (!thread) return yield* new AndroidPreviewNotFound();
      const project = yield* projects
        .getById(thread.projectId)
        .pipe(Effect.mapError((cause) => new WorkspaceError({ cause })));
      if (Option.isNone(project)) return yield* new AndroidPreviewNotFound();
      const root = yield* fs
        .realPath(thread.worktreePath ?? project.value.workspaceRoot)
        .pipe(Effect.mapError((cause) => new WorkspaceError({ cause })));
      if (!(yield* known.contains(root))) return yield* new AndroidPreviewNotFound();
      return root;
    });
    const changes = Effect.fn("AndroidPreviewService.changes")(function* (root: string) {
      const status = yield* git
        .statusDetailsLocal(root, { includeDivergence: false, includeBranchChanges: false })
        .pipe(Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }));
      return status?.isRepo ? status.workingTree.files.map((file) => file.path) : null;
    });
    return PreviewWorkspace.of({ workspace, contains: known.contains, changes });
  }),
);

function variantKey(entry: Pick<AndroidPreviewEntry, "methodFqn" | "name" | "previewParams">) {
  const params = Object.entries(entry.previewParams ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return (
    entry.methodFqn + "#" + (Hash.string(JSON.stringify([entry.name, params])) >>> 0).toString(16)
  );
}

const make = Effect.gen(function* () {
  const { workspace, contains, changes: gitChanges } = yield* PreviewWorkspace;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const dependencies = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const bind = Effect.provideContext(dependencies);
  const tools = yield* Effect.cachedWithTTL(bind(AndroidToolchain.discover()), "1 minute");
  const artifacts = yield* PreviewArtifacts.store;
  const grants = yield* DesignHandoff.grants;
  const backgrounds = yield* HandoffBackgrounds.make(
    workspace,
    contains,
    grants.demo,
    grants.mirror,
  );
  const save = yield* Recordings.writer;
  const permit = yield* Semaphore.make(1);
  const active = new Set<Work>();
  const jobs = new Map<string, Job>();
  const scans = new Map<string, { result: AndroidPreviewList; expires: number }>();
  let rendered = false;

  const modules = Effect.fn("AndroidPreviewService.modules")(function* (threadId: ThreadId) {
    const root = yield* workspace(threadId);
    return { ...(yield* bind(GradleModules.scan(root))), toolchain: (yield* tools).status };
  });
  const invoke = Effect.fn("AndroidPreviewService.invoke")(function* (
    action: "list" | "render" | "release",
    root?: string,
    module?: string,
    args: readonly string[] = [],
  ) {
    const toolchain = yield* tools;
    if (!toolchain.android) return yield* new PreviewFailure({ code: "missing_cli" });
    const build: string[] = [];
    let moduleDir = root;
    if (root && module) {
      const found = (yield* bind(GradleModules.scan(root))).modules.find((m) => m.id === module);
      if (!found || !(yield* contains(root)))
        return yield* new PreviewFailure({ code: "workspace" });
      moduleDir = path.join(root, found.relativeDir);
      build.push("--build-working-dir", moduleDir, "--build-workspace", root, "--format", "json");
    }
    const response = yield* runner
      .run({
        command: toolchain.android,
        args: ["preview", action, ...build, ...args],
        cwd: root,
        env: toolchain.env,
        timeout:
          action === "render" ? "300 seconds" : action === "list" ? "120 seconds" : "15 seconds",
        onSpawn: () => {
          if (action === "render") rendered = true;
        },
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PreviewFailure({
              code: cause._tag === "ProcessTimeoutError" ? "timeout" : "process",
              cause,
            }),
        ),
      );
    return { code: response.code, stdout: response.stdout, moduleDir };
  });
  const releaseDaemon = Effect.fn("AndroidPreviewService.releaseDaemon")(function* () {
    const released = yield* invoke("release").pipe(
      Effect.map((r) => r.code === 0),
      Effect.orElseSucceed(() => false),
    );
    if (released) rendered = false;
    return { released };
  });
  yield* Effect.addFinalizer(() => (rendered ? releaseDaemon() : Effect.void));
  const release = Effect.fn("AndroidPreviewService.release")(function* () {
    if (active.size) return yield* new PreviewBusy();
    const result = yield* releaseDaemon().pipe(permit.withPermitsIfAvailable(1));
    if (Option.isNone(result)) return yield* new PreviewBusy();
    return result.value;
  });
  const prune = Effect.fn("AndroidPreviewService.prune")(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, job] of jobs) if (job.expires <= now) jobs.delete(id);
    for (const [key, scan] of scans) if (scan.expires <= now) scans.delete(key);
    yield* artifacts.prune(0, false);
  });
  yield* Effect.forkScoped(Effect.forever(Effect.sleep("1 minute").pipe(Effect.andThen(prune()))));

  const changed = Effect.fn("AndroidPreviewService.changed")(function* (root: string) {
    const status = yield* gitChanges(root);
    const files = new Set<string>();
    for (const file of status ?? []) {
      const absolute = path.resolve(root, file.replaceAll("\\", "/"));
      if (/\.(kt|java)$/.test(absolute) && KnownWorkspaces.isWithinRoot(path, absolute, root))
        files.add(path.relative(root, absolute).split(path.sep).join("/"));
    }
    return { gitAvailable: status !== null, changedFiles: [...files] };
  });
  const scan = Effect.fn("AndroidPreviewService.scan")(function* (
    root: string,
    module: string,
    key: string,
  ) {
    const [output, changes] = yield* Effect.all([invoke("list", root, module), changed(root)], {
      concurrency: 2,
    });
    if (output.code !== 0) return yield* new PreviewFailure({ code: "list" });
    const parsed = yield* decodeList(output.stdout).pipe(
      Effect.mapError((cause) => new PreviewFailure({ code: "output", cause })),
    );
    if (!parsed.success) return yield* new PreviewFailure({ code: "list" });
    const files = new Set(changes.changedFiles);
    const locations = yield* bind(
      GradleModules.locations(
        root,
        output.moduleDir ?? root,
        parsed.previews.map((p) => p.methodFqn),
        files,
      ),
    );
    const counts = new Map<string, number>();
    const previews = parsed.previews.map((entry) => {
      const location = locations.get(entry.methodFqn);
      const variant = variantKey(entry);
      const ordinal = counts.get(variant) ?? 0;
      counts.set(variant, ordinal + 1);
      return {
        ...entry,
        id: ordinal ? variant + "-" + ordinal : variant,
        ...location,
        changed: !!location && files.has(location.sourcePath),
      };
    });
    const now = yield* Clock.currentTimeMillis;
    const result = {
      module,
      previews,
      ...changes,
      scannedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      cached: false,
    };
    scans.set(key, { result, expires: now + 60000 });
    return { kind: "list" as const, result };
  });
  const draw = Effect.fn("AndroidPreviewService.draw")(
    function* (owner: string, root: string, request: AndroidPreviewRenderRequest) {
      const start = yield* Clock.currentTimeMillis;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-android-render-" });
      const output = yield* fs.realPath(dir);
      const response = yield* invoke("render", root, request.module, [
        "--component-tree",
        "--daemon",
        "--output",
        output,
        ...request.methodFqns.flatMap((fqn) => ["--fqn", fqn]),
      ]);
      // A mixed batch exits 1 while still returning usable images and component trees.
      const result = yield* artifacts
        .save(owner, root, request.module, output, response.stdout, start)
        .pipe(
          bind,
          Effect.mapError((cause) => new PreviewFailure({ code: "render", cause })),
        );
      return { kind: "render" as const, result };
    },
    Effect.scoped,
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(new PreviewFailure({ code: "render", cause })),
    }),
  );

  const enqueue = Effect.fn("AndroidPreviewService.enqueue")(function* <
    K extends "list" | "render",
  >(owner: string, kind: K, task: Effect.Effect<Completed, PreviewFailure>, key?: string) {
    const id = yield* random.uuidV4();
    const shared = key
      ? [...active].find((work) => work.key === key && work.handles.size)
      : undefined;
    if (!shared && active.size >= 8) return yield* new AndroidPreviewQueueFull();
    const work: Work = shared ?? { running: false, handles: new Set(), ...(key && { key }) };
    const pending = (jobId: string) => ({
      jobId,
      kind,
      state: work.running ? ("running" as const) : ("queued" as const),
    });
    for (const jobId of work.handles) if (jobs.get(jobId)?.owner === owner) return pending(jobId);
    work.handles.add(id);
    jobs.set(id, { owner, value: pending(id), work, expires: Infinity });
    if (shared) return pending(id);
    active.add(work);
    const execute = Effect.suspend(() => {
      work.running = true;
      for (const jobId of work.handles) {
        const job = jobs.get(jobId);
        if (job) job.value = { jobId, kind, state: "running" };
      }
      return task;
    }).pipe(
      permit.withPermit,
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const expires = (yield* Clock.currentTimeMillis) + 30 * 60000;
          active.delete(work);
          for (const jobId of work.handles) {
            const job = jobs.get(jobId);
            if (!job) continue;
            job.work = null;
            job.expires = expires;
            if (Exit.isSuccess(exit)) job.value = { jobId, state: "completed", ...exit.value };
            else if (Cause.hasInterruptsOnly(exit.cause))
              job.value = { jobId, kind, state: "cancelled" };
            else {
              const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
              job.value = {
                jobId,
                kind,
                state: "failed",
                error: {
                  code: failure?.code ?? "internal",
                  message: failure?.message ?? "Android preview job failed.",
                },
              };
            }
          }
        }),
      ),
      Effect.ignore,
      Effect.asVoid,
    );
    work.fiber = yield* Effect.forkIn(execute, scope, { startImmediately: true });
    return pending(id);
  }, Effect.uninterruptible);

  const list = Effect.fn("AndroidPreviewService.list")(function* (
    owner: string,
    threadId: ThreadId,
    module: string,
    refresh = false,
  ) {
    const root = yield* workspace(threadId);
    const key = root + "\0" + module;
    const hit = scans.get(key);
    if (!refresh && hit && hit.expires > (yield* Clock.currentTimeMillis)) {
      const changes = yield* changed(root);
      const files = new Set(changes.changedFiles);
      const previews = hit.result.previews.map((p) => ({
        ...p,
        changed: !!p.sourcePath && files.has(p.sourcePath),
      }));
      return {
        state: "completed" as const,
        result: { ...hit.result, ...changes, previews, cached: true },
      };
    }
    return yield* enqueue(owner, "list", scan(root, module, key), key);
  });
  const render = Effect.fn("AndroidPreviewService.render")(function* (
    owner: string,
    request: AndroidPreviewRenderRequest,
  ) {
    const root = yield* workspace(request.threadId);
    return yield* enqueue(owner, "render", draw(owner, root, request));
  });
  const lookup = (owner: string, id: string) => {
    const item = jobs.get(id);
    return item?.owner === owner ? item : null;
  };
  const job = Effect.fn("AndroidPreviewService.job")(function* (
    owner: string,
    id: string,
    wait = false,
  ) {
    const item = lookup(owner, id);
    if (!item) return yield* new AndroidPreviewNotFound();
    if (wait && item.work?.fiber) yield* Fiber.await(item.work.fiber);
    return item.value;
  });
  const cancel = Effect.fn("AndroidPreviewService.cancel")(function* (owner: string, id: string) {
    const now = yield* Clock.currentTimeMillis;
    const item = lookup(owner, id);
    if (!item) return yield* new AndroidPreviewNotFound();
    const work = item.work;
    if (!work) return { cancelled: false };
    work.handles.delete(id);
    item.value = { state: "cancelled", kind: item.value.kind, jobId: id };
    item.work = null;
    item.expires = now + 30 * 60000;
    if (!work.handles.size && work.fiber) yield* Fiber.interrupt(work.fiber);
    return { cancelled: true };
  });
  const record = Effect.fn("AndroidPreviewService.record")(function* (input: Recordings.Upload) {
    return yield* save(input, (yield* tools).ffmpeg);
  });
  return AndroidPreviewService.of({
    ...backgrounds,
    modules,
    list,
    render,
    job,
    cancel,
    release,
    record,
    artifact: artifacts.open,
    handoff: grants.list,
    handoffFile: grants.open,
  });
});
export const layerWithWorkspace = Layer.effect(AndroidPreviewService, make);
export const layer = layerWithWorkspace.pipe(Layer.provide(layerWorkspace));
