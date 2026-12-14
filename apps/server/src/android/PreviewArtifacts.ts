import type { AndroidPreviewRenderResult } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { openMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { sourceFiles } from "./GradleModules.ts";

const decodeRender = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      results: Schema.Array(
        Schema.Struct({
          previewId: Schema.String,
          methodFqn: Schema.String,
          imagePath: Schema.optional(Schema.String),
          componentTreePath: Schema.optional(Schema.String),
          issues: Schema.optional(
            Schema.Array(
              Schema.Struct({
                severity: Schema.String,
                type: Schema.optionalKey(Schema.String),
                message: Schema.optional(Schema.String),
                stackTrace: Schema.optional(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);
const decodeTree = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      width: Schema.optionalKey(Schema.Number),
      height: Schema.optionalKey(Schema.Number),
      densityDpi: Schema.optionalKey(Schema.Number),
      components: Schema.Array(Schema.Unknown),
    }),
  ),
);

const limit = 512 * 1024 * 1024;
const ttl = 30 * 60 * 1000;
interface Stored {
  owner: string;
  dir: string;
  expires: number;
  bytes: number;
  readers: number;
  files: Map<string, { device: string; inode: string; contentType: string }>;
}

class ArtifactLimitError extends Schema.TaggedError<ArtifactLimitError>()(
  "ArtifactLimitError",
  {},
) {}

function bounded(text: string) {
  const bytes = Buffer.from(text.replace(/<[^>]*>/g, ""));
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, 16384), {
    stream: true,
  });
}

function collectSources(components: readonly unknown[], names: Set<string>) {
  const pending = [...components];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    if ("children" in item && Array.isArray(item.children))
      for (const child of item.children) pending.push(child);
    if (!("sourceLocation" in item)) continue;
    const location = item.sourceLocation;
    if (
      location &&
      typeof location === "object" &&
      "fileName" in location &&
      typeof location.fileName === "string" &&
      /^[^\\/]+\.(kt|java)$/.test(location.fileName)
    )
      names.add(location.fileName);
  }
}

export const store = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const renders = new Map<string, Stored>();
  let total = 0;
  const remove = (dir: string) =>
    fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
  const prune = Effect.fn("PreviewArtifacts.prune")(function* (
    incoming: number,
    shutdown: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const removed: string[] = [];
    for (const [id, render] of renders) {
      if (!shutdown && (render.readers > 0 || (render.expires > now && total + incoming <= limit)))
        continue;
      renders.delete(id);
      total -= render.bytes;
      removed.push(render.dir);
    }
    yield* Effect.forEach(removed, remove, { discard: true });
  }, Effect.uninterruptible);
  yield* Effect.addFinalizer(() => prune(0, true));

  const open = Effect.fn("PreviewArtifacts.open")(function* (
    owner: string,
    id: string,
    name: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const render = renders.get(id);
    const file = render?.files.get(name);
    if (!render || !file || render.owner !== owner || render.expires <= now) return null;
    render.readers++;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        render.readers--;
      }),
    );
    const media = yield* openMediaFile(path.join(render.dir, name), file).pipe(
      Effect.orElseSucceed(() => null),
    );
    return media ? { media, contentType: file.contentType } : null;
  });

  const save = Effect.fn("PreviewArtifacts.save")(function* (
    owner: string,
    root: string,
    module: string,
    output: string,
    stdout: string,
    start: number,
  ) {
    const parsed = yield* decodeRender(stdout);
    const id = yield* random.uuidV4();
    const dir = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix: "t3-android-artifacts-" }),
      (temp) => Effect.suspend(() => (renders.has(id) ? Effect.void : remove(temp))),
    );
    const canonical = yield* fs.realPath(dir);
    const files: Stored["files"] = new Map();
    let bytes = 0;
    const sources = new Set<string>();
    const results: AndroidPreviewRenderResult["results"][number][] = [];
    for (const [index, entry] of parsed.results.entries()) {
      const urls: {
        imageUrl?: string;
        componentTreeUrl?: string;
        width?: number;
        height?: number;
        densityDpi?: number;
      } = {};
      for (const ext of ["png", "json"]) {
        const input = ext === "png" ? entry.imagePath : entry.componentTreePath;
        if (!input || !input.endsWith("." + ext)) continue;
        const file = path.resolve(output, input);
        if (!isWithinRoot(path, file, output)) continue;
        const media = yield* openMediaFile(file).pipe(Effect.orElseSucceed(() => null));
        if (
          !media ||
          media.info.size === 0n ||
          media.info.nlink !== 1n ||
          media.info.size > 32n * 1024n * 1024n
        )
          continue;
        const name = index + "." + ext;
        const url = "/api/android-preview/artifacts/" + id + "/" + name;
        if (ext === "png") {
          const header = Buffer.from(yield* readMediaFileHeader(file, media, 24));
          if (
            header.length !== 24 ||
            header.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452"
          )
            continue;
          if (!header.readUInt32BE(16) || !header.readUInt32BE(20) || media.info.size < 45n)
            continue;
          urls.width = header.readUInt32BE(16);
          urls.height = header.readUInt32BE(20);
          urls.imageUrl = url;
        } else {
          const data = yield* readMediaFileHeader(file, media, Number(media.info.size));
          const tree = yield* decodeTree(new TextDecoder().decode(data)).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (!tree) continue;
          const { components, ...dimensions } = tree;
          collectSources(components, sources);
          Object.assign(urls, dimensions);
          urls.componentTreeUrl = url;
        }
        bytes += Number(media.info.size);
        if (bytes > limit) return yield* new ArtifactLimitError();
        yield* fs.rename(file, path.join(canonical, name));
        files.set(name, {
          device: String(media.info.dev),
          inode: String(media.info.ino),
          contentType: ext === "png" ? "image/png" : "application/json",
        });
      }
      const issues = (entry.issues ?? []).map((issue) => ({
        severity: issue.severity.slice(0, 64),
        ...(issue.type && { type: issue.type.slice(0, 128) }),
        message: bounded(issue.message ?? ""),
        ...(issue.stackTrace && { stackTrace: bounded(issue.stackTrace) }),
      }));
      const status = !urls.imageUrl
        ? "error"
        : issues.some((issue) => issue.severity === "ERROR")
          ? "partial"
          : "ok";
      results.push({
        previewId: entry.previewId,
        methodFqn: entry.methodFqn,
        status,
        issues,
        ...urls,
      });
    }
    const matches = new Map<string, string | null>();
    if (sources.size) {
      for (const file of yield* sourceFiles(root)) {
        const name = path.basename(file);
        if (sources.has(name)) matches.set(name, matches.has(name) ? null : file);
      }
    }
    const sourceFileMap: Record<string, string> = {};
    for (const [name, file] of matches) if (file) sourceFileMap[name] = file;
    yield* prune(bytes, false);
    if (total + bytes > limit) return yield* new ArtifactLimitError();
    const now = yield* Clock.currentTimeMillis;
    const expires = now + ttl;
    if (files.size) renders.set(id, { owner, dir: canonical, files, expires, bytes, readers: 0 });
    total += bytes;
    return {
      renderId: id,
      module,
      success: parsed.success && results.every((r) => r.status === "ok"),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expires)),
      durationMs: now - start,
      sourceFileMap,
      results,
    };
  }, Effect.scoped);
  return { open, save, prune };
});
