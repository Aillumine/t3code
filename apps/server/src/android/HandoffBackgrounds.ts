import {
  AndroidPreviewNotFound,
  type AndroidPreviewDebugBackground,
  type AndroidPreviewDebugBackgroundList,
  type AndroidPreviewDeleteDebugBackgroundRequest,
  type AndroidPreviewExtractBackgroundsRequest,
  type AndroidPreviewExtractedBackgrounds,
  type AndroidPreviewImportDebugBackgroundRequest,
  type ThreadId,
} from "@t3tools/contracts";
import { isPrivateNetworkHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { openMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import { decodeHtmlAttribute } from "../project/ProjectFaviconResolver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import type { PreviewWorkspace } from "./AndroidPreviewService.ts";
import type * as DesignHandoff from "./DesignHandoff.ts";
import * as GradleModules from "./GradleModules.ts";

const MiB = 1024 * 1024;
const imageLimit = 20 * MiB;
const raster = /\.(?:png|jpe?g|webp)$/i;
const managed = /^preview_handoff_[a-z0-9_]+\.(?:png|jpe?g|webp)$/;
const localOrigin = "https://handoff.invalid";
type Candidate = AndroidPreviewExtractedBackgrounds["candidates"][number];
type FindDemo = Effect.Success<typeof DesignHandoff.grants>["demo"];
type FindMirror = Effect.Success<typeof DesignHandoff.grants>["mirror"];
type Demo = NonNullable<Effect.Success<ReturnType<FindDemo>>>;

export class BackgroundError extends Schema.TaggedError<BackgroundError>()("BackgroundError", {
  reason: Schema.Literals(["url", "download", "limit", "path", "image", "name", "storage"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return {
      url: "Choose an HTTP or HTTPS prototype or image URL without credentials.",
      download: "Could not load the prototype or image.",
      limit: "The prototype or image exceeds the size limit.",
      path: "Invalid handoff or debug drawable path.",
      image: "Choose a valid PNG, JPEG, or WebP image.",
      name: "Choose a drawable name containing letters or numbers.",
      storage: "Could not access the debug drawable directory.",
    }[this.reason];
  }
}

function resourceName(input: string) {
  const prefix = "preview_handoff_";
  const suffix = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .replace(/^preview_handoff(?:_|$)/, "")
    .slice(0, 64 - prefix.length)
    .replace(/_$/, "");
  return suffix ? prefix + suffix : null;
}

function httpUrl(value: string, base?: URL) {
  if (!value || value.length > 2048) return null;
  const url = URL.parse(value, base?.href);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  url.hash = "";
  return url.href.length <= 2048 ? url : null;
}

const download = Effect.fn("HandoffBackgrounds.download")(
  function* (start: URL, limit: number, page = start, script = false) {
    // Only the explicitly selected origin can be on a LAN. Pin other destinations
    // to public addresses at connection time, including stylesheet redirects.
    const host = normalizeHostname(page.hostname);
    const lan =
      isPrivateNetworkHost(host) && !/^(?:0\.|169\.254\.|fe[89ab]|::ffff:|::$)/i.test(host);
    const transport = McpWebhookTransport.make(lan ? [host] : []);
    return yield* Effect.gen(function* () {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      let url = start;
      for (let hop = 0; hop <= 5; hop++) {
        if (
          url.origin !== page.origin &&
          (script || (lan && normalizeHostname(url.hostname) === host))
        )
          return yield* new BackgroundError({ reason: "url" });
        yield* transport.check(url);
        const response = yield* client.get(url);
        const location = response.headers.location;
        if (location && [301, 302, 303, 307, 308].includes(response.status)) {
          const next = httpUrl(location, url);
          if (!next) return yield* new BackgroundError({ reason: "url" });
          url = next;
          continue;
        }
        if (response.status !== 200) return yield* new BackgroundError({ reason: "download" });
        let size = 0;
        const bytes = yield* response.stream.pipe(
          Stream.takeWhile((chunk) => (size += chunk.length) <= limit),
          Stream.mkUint8Array,
        );
        if (size > limit) return yield* new BackgroundError({ reason: "limit" });
        return { bytes, url };
      }
      return yield* new BackgroundError({ reason: "download" });
    }).pipe(
      Effect.provide(transport.layerClient),
      Effect.timeout(limit === imageLimit ? "180 seconds" : "30 seconds"),
    );
  },
  Effect.scoped,
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.catchTags({
    WebhookAddressRejected: (cause) => Effect.fail(new BackgroundError({ reason: "url", cause })),
    HttpClientError: (cause) => Effect.fail(new BackgroundError({ reason: "download", cause })),
    TimeoutError: (cause) => Effect.fail(new BackgroundError({ reason: "download", cause })),
  }),
);

const readDemo = Effect.fn("HandoffBackgrounds.readDemo")(
  function* (demo: Demo, relative: string, limit: number) {
    if (!demo.validPath(relative)) return yield* new BackgroundError({ reason: "path" });
    const file = yield* demo.open(relative);
    if (!file) return yield* new AndroidPreviewNotFound();
    const size = Number(file.media.info.size);
    if (size > limit) return yield* new BackgroundError({ reason: "limit" });
    const bytes = yield* readMediaFileHeader(relative, file.media, size);
    if (bytes.length !== size) return yield* new BackgroundError({ reason: "download" });
    return bytes;
  },
  Effect.scoped,
  Effect.catchTags({
    MediaFileReadError: (cause) => Effect.fail(new BackgroundError({ reason: "download", cause })),
  }),
);

function attributes(tag: string) {
  const attrs = new Map<string, string>();
  for (const [, key, double, single, raw] of tag.matchAll(
    /\s([^\s=<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
  )) {
    attrs.set(key!.toLowerCase(), decodeHtmlAttribute(double ?? single ?? raw ?? "", true));
  }
  return attrs;
}

function collector(page: URL, demo: Demo | null, remoteOrigin: string | null = null) {
  const images: Candidate[] = [];
  const sheets = new Set<string>();
  const scripts = new Set<string>();
  const frames = new Set<string>();
  const resolve = (value: string, base: URL) => {
    const url = httpUrl(value, base);
    if (!url || !demo) return url;
    if (url.origin !== localOrigin || !url.pathname.startsWith(demo.prefix)) return null;
    return demo.validPath(url.pathname.slice(demo.prefix.length)) ? url : null;
  };
  function addFrame(value: string, base: URL) {
    if (frames.size >= 3) return;
    const cleaned = value.trim().replace(/\?$/, "");
    const url = resolve(cleaned, base);
    if (!url || url.origin !== page.origin) return;
    if (!/\.html?$/i.test(url.pathname) || url.pathname === page.pathname) return;
    frames.add(url.href);
  }
  function add(
    value: string,
    base: URL,
    kind: Candidate["kind"],
    reason: string,
    score: number,
    tag = "",
    strongHero = false,
  ) {
    const resolved = resolve(value, base);
    if (!resolved || !raster.test(resolved.pathname)) return;
    const fileName = safeDecodeURIComponent(resolved.pathname.split("/").at(-1)!);
    const localRel = demo ? resolved.pathname.slice(demo.prefix.length) : null;
    const url =
      localRel !== null
        ? remoteOrigin !== null
          ? new URL(localRel, remoteOrigin + "/").href
          : localRel
        : resolved.href;
    const previewUrl = localRel !== null ? demo!.prefix + localRel : url;
    if (/bg|background|hero|backdrop|pagebg|paywall|wallpaper|cover/i.test(fileName)) score += 35;
    if (
      (kind === "img" || kind === "script") &&
      /icon|avatar|logo|pointer|thumb|voice|badge|emoji|spinner/i.test(fileName + " " + tag)
    )
      score -= 35;
    if (
      !strongHero &&
      (kind === "hero-img" || kind === "img") &&
      /(?:^|[-_\s])(?:option|preview|sample|swatch|thumb)(?:$|[-_.\s])/i.test(fileName + " " + tag)
    )
      score -= 30;
    // Keep memory bounded even for bundles with thousands of asset paths.
    if (images.length === 24 && score <= images[23]!.score) return;
    const index = images.findIndex((item) => item.url === url);
    if (index >= 0) {
      if (kind === "script" || images[index]!.score >= score) return;
      images.splice(index, 1);
    }
    images.push({
      url,
      previewUrl,
      fileName,
      suggestedName: resourceName(fileName.replace(raster, "")) ?? "preview_handoff_background",
      kind,
      reason,
      score,
    });
    images.sort((a, b) => b.score - a.score);
    if (images.length > 24) images.pop();
  }
  function css(source: string, base: URL) {
    for (const [, declaration] of source.matchAll(/\bbackground(?:-image)?\s*:([^;}]+)/gi)) {
      for (const [, double, single, raw] of declaration!.matchAll(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s'")]+))\s*\)/gi,
      )) {
        add(double ?? single ?? raw ?? "", base, "css-bg", "CSS background-image", 70);
      }
    }
  }
  function literals(source: string, base: URL, markup = false, collectFrames = false) {
    for (const [, value] of source.matchAll(/["'\x60]([^"'\x60\s<>]{1,2048})["'\x60]/g)) {
      if (!value) continue;
      const decoded = markup ? decodeHtmlAttribute(value, true) : value.replaceAll("\\/", "/");
      if (/\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(decoded)) {
        add(decoded, base, "script", "Image path in source", 15);
      } else if (collectFrames && /\.html?(?:[?#]|$)/i.test(decoded)) {
        addFrame(decoded, base);
      }
    }
  }
  function html(source: string, base = page, collectFrames = true) {
    for (const [tag, name] of source.matchAll(/<([a-z][\w-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
      const type = name!.toLowerCase();
      if (!["link", "img", "script", "iframe"].includes(type) && !/\sstyle\s*=/i.test(tag))
        continue;
      const attrs = attributes(tag);
      const style = attrs.get("style");
      if (style) css(style, base);
      const high = attrs.get("fetchpriority")?.toLowerCase() === "high";
      const src = attrs.get("src") ?? "";
      if (type === "link") {
        const rel = attrs.get("rel")?.toLowerCase().split(/\s+/);
        const href = attrs.get("href") ?? "";
        if (rel?.includes("preload") && attrs.get("as")?.toLowerCase() === "image")
          add(href, base, "preload", high ? "preload (high priority)" : "preload", high ? 110 : 80);
        if (rel?.includes("stylesheet") && sheets.size < 5) {
          const url = resolve(href, base);
          if (url) sheets.add(url.href);
        }
      } else if (type === "img") {
        const identity = [attrs.get("id"), attrs.get("class")].join(" ");
        const strongHero =
          /\b(?:hero|imghero|page-?bg|chat-?bg|screen-?bg|backdrop|wallpaper)\b/i.test(identity);
        const heroByIdentity =
          strongHero ||
          /bg|background|hero|backdrop|cover|wallpaper|banner|screen|stage/i.test(identity);
        const heroByAlt =
          !heroByIdentity &&
          /bg|background|hero|backdrop|cover|wallpaper|banner|screen|stage/i.test(
            attrs.get("alt") ?? "",
          );
        const hero = heroByIdentity || heroByAlt;
        const baseScore =
          strongHero && high ? 105 : (heroByIdentity ? 60 : heroByAlt ? 45 : 25) + (high ? 25 : 0);
        add(
          src,
          base,
          hero ? "hero-img" : "img",
          hero ? "hero image" : "image",
          baseScore,
          tag,
          strongHero,
        );
      } else if (type === "iframe" && collectFrames) {
        addFrame(src, base);
      } else if (type === "script" && scripts.size < 3) {
        const url = resolve(src, base);
        if (url?.origin === page.origin) scripts.add(url.href);
      }
    }
    for (const [, block] of source.matchAll(/<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi))
      css(block!, base);
    literals(source, base, true, collectFrames);
  }
  return { images, sheets, scripts, frames, html, css, literals };
}

const extract = Effect.fn("HandoffBackgrounds.extract")(function* (
  page: URL,
  demo: Demo | null,
  remotePage: URL | null = null,
): Effect.fn.Return<AndroidPreviewExtractedBackgrounds, BackgroundError | AndroidPreviewNotFound> {
  const load = Effect.fn("HandoffBackgrounds.load")(function* (
    url: URL,
    limit: number,
    script = false,
  ) {
    const result = demo
      ? { url, bytes: yield* readDemo(demo, url.pathname.slice(demo.prefix.length), limit) }
      : yield* download(url, limit, page, script);
    return { url: result.url, text: new TextDecoder().decode(result.bytes) };
  });
  const document = yield* load(page, 4 * MiB);
  page = document.url;
  const scan = collector(page, demo, remotePage?.origin ?? null);
  scan.html(document.text, page, true);
  if (scan.frames.size > 0) {
    const embedded = yield* Effect.forEach(
      scan.frames,
      (url) => load(new URL(url), 4 * MiB, false).pipe(Effect.orElseSucceed(() => null)),
      { concurrency: 3 },
    );
    for (const frame of embedded) {
      if (frame) scan.html(frame.text, frame.url, false);
    }
  }
  const linked = Effect.fn("HandoffBackgrounds.linked")(function* (
    urls: Set<string>,
    script: boolean,
  ) {
    const sources = yield* Effect.forEach(
      urls,
      (url) =>
        load(new URL(url), script ? 2 * MiB : MiB, script).pipe(Effect.orElseSucceed(() => null)),
      { concurrency: 3 },
    );
    for (const source of sources) {
      if (!source) continue;
      if (script) scan.literals(source.text, page);
      else scan.css(source.text, source.url);
    }
  });
  yield* linked(scan.sheets, false);
  if (scan.images.length < 3) yield* linked(scan.scripts, true);
  const title = document.text.match(/<title\b[^>]*>([^<]*)<\/title\s*>/i)?.[1]?.trim();
  return {
    sourceUrl: remotePage?.href ?? demo?.url ?? page.href,
    ...(title && { pageTitle: decodeHtmlAttribute(title.slice(0, 512), true) }),
    candidates: scan.images,
  };
});

function imageHeader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = (ext: "png" | "jpg" | "webp", width: number, height: number) =>
    width && height
      ? { ext, width, height, mimeType: ext === "jpg" ? "image/jpeg" : "image/" + ext }
      : null;
  if (
    bytes.length >= 24 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452
  ) {
    return size("png", view.getUint32(16), view.getUint32(20));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ((marker === 0xc0 || marker === 0xc2) && length >= 8)
        return size("jpg", view.getUint16(offset + 5), view.getUint16(offset + 3));
      offset += length;
    }
  }
  if (bytes.length >= 25 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return size("webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (bytes.length >= 30) {
      if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a)
        return size("webp", view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
      if (chunk === "VP8X")
        return size(
          "webp",
          (view.getUint32(24, true) & 0xffffff) + 1,
          (view.getUint32(26, true) >>> 8) + 1,
        );
    }
  }
  return null;
}

function describe(
  directory: string,
  fileName: string,
  header: NonNullable<ReturnType<typeof imageHeader>>,
  sizeBytes: number,
): AndroidPreviewDebugBackground {
  const name = fileName.replace(raster, "");
  return {
    resourceName: name,
    fileName,
    relativePath: directory + "/" + fileName,
    drawableRef: "R.drawable." + name,
    mimeType: header.mimeType,
    width: header.width,
    height: header.height,
    sizeBytes,
  };
}

const storageErrors = {
  PlatformError: (cause: PlatformError.PlatformError) =>
    Effect.fail(new BackgroundError({ reason: "storage", cause })),
};

export const make = Effect.fn("HandoffBackgrounds.make")(function* (
  workspace: PreviewWorkspace["Service"]["workspace"],
  contains: PreviewWorkspace["Service"]["contains"],
  findDemo: FindDemo,
  findMirror?: FindMirror,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const extractBackgrounds = Effect.fn("AndroidPreviewService.extractBackgrounds")(function* (
    request: AndroidPreviewExtractBackgroundsRequest,
  ) {
    if (request.kind === "demo") {
      const demo = yield* findDemo(request.demoId);
      if (!demo) return yield* new AndroidPreviewNotFound();
      return yield* extract(new URL(demo.url, localOrigin), demo);
    }
    const url = httpUrl(request.url);
    if (!url) return yield* new BackgroundError({ reason: "url" });
    const mirror = findMirror ? yield* findMirror(url) : null;
    if (mirror) return yield* extract(new URL(mirror.url, localOrigin), mirror, url);
    return yield* extract(url, null);
  });

  const target = Effect.fn("HandoffBackgrounds.target")(function* (
    threadId: ThreadId,
    module: string,
  ) {
    const root = yield* workspace(threadId);
    const found = (yield* GradleModules.scan(root).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    )).modules.find((entry) => entry.id === module);
    if (!found) return yield* new AndroidPreviewNotFound();
    const base = path.resolve(root, found.relativeDir);
    const parts = ["src", "debug", "res", "drawable-nodpi"];
    const directory = path.join(base, ...parts);
    if (!isWithinRoot(path, directory, root)) return yield* new BackgroundError({ reason: "path" });
    const relative = path.relative(root, directory).split(path.sep).join("/");
    const check = Effect.fn("HandoffBackgrounds.check")(function* (create: boolean) {
      if (!(yield* contains(root))) return yield* new AndroidPreviewNotFound();
      if ((yield* fs.realPath(base)) !== base)
        return yield* new BackgroundError({ reason: "path" });
      let parent = base;
      for (const part of parts) {
        parent = path.join(parent, part);
        if (!(yield* fs.exists(parent))) {
          if (!create) return false;
          yield* fs.makeDirectory(parent);
        }
        if ((yield* fs.realPath(parent)) !== parent)
          return yield* new BackgroundError({ reason: "path" });
      }
      return true;
    });
    return { directory, relative, check };
  });

  const regularFile = Effect.fn("HandoffBackgrounds.regularFile")(function* (file: string) {
    const info = yield* fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (info && info.type !== "File") return yield* new BackgroundError({ reason: "path" });
    return info !== null;
  });

  const save = Effect.fn("HandoffBackgrounds.save")(
    function* (dest: Effect.Success<ReturnType<typeof target>>, name: string, bytes: Uint8Array) {
      const header = imageHeader(bytes);
      if (!header) return yield* new BackgroundError({ reason: "image" });
      yield* dest.check(true);
      const fileName = name + "." + header.ext;
      const stale: string[] = [];
      for (const ext of ["png", "jpg", "jpeg", "webp"]) {
        const sibling = path.join(dest.directory, name + "." + ext);
        if ((yield* regularFile(sibling)) && ext !== header.ext) stale.push(sibling);
      }
      const temp = yield* fs.makeTempFileScoped({ directory: dest.directory, prefix: ".handoff-" });
      yield* fs.writeFile(temp, bytes);
      yield* fs.rename(temp, path.join(dest.directory, fileName));
      for (const sibling of stale) yield* fs.remove(sibling, { force: true });
      return describe(dest.relative, fileName, header, bytes.length);
    },
    Effect.scoped,
    Effect.uninterruptible,
    lock.withPermit,
    Effect.catchTags(storageErrors),
  );

  const importDebugBackground = Effect.fn("AndroidPreviewService.importDebugBackground")(function* (
    request: AndroidPreviewImportDebugBackgroundRequest,
  ) {
    const name = resourceName(request.resourceName);
    if (!name) return yield* new BackgroundError({ reason: "name" });
    const dest = yield* target(request.threadId, request.module);
    const { source } = request;
    if (source.kind === "demo") {
      const demo = yield* findDemo(source.demoId);
      if (!demo) return yield* new AndroidPreviewNotFound();
      if (!raster.test(source.relativePath)) return yield* new BackgroundError({ reason: "image" });
      return yield* save(dest, name, yield* readDemo(demo, source.relativePath, imageLimit));
    }
    const url = httpUrl(source.url);
    if (!url) return yield* new BackgroundError({ reason: "url" });
    const mirror = findMirror ? yield* findMirror(url) : null;
    const bytes = mirror
      ? yield* readDemo(mirror, mirror.relativePath, imageLimit)
      : (yield* download(url, imageLimit)).bytes;
    return yield* save(dest, name, bytes);
  });

  const listDebugBackgrounds = Effect.fn("AndroidPreviewService.listDebugBackgrounds")(function* (
    threadId: ThreadId,
    module: string,
  ) {
    const dest = yield* target(threadId, module);
    const items: AndroidPreviewDebugBackground[] = [];
    if (yield* dest.check(false)) {
      for (const fileName of (yield* fs.readDirectory(dest.directory)).sort()) {
        if (!managed.test(fileName)) continue;
        const file = path.join(dest.directory, fileName);
        const item = yield* Effect.gen(function* () {
          const media = yield* openMediaFile(file);
          if (!media) return null;
          const size = Number(media.info.size);
          let header = imageHeader(yield* readMediaFileHeader(file, media, Math.min(size, 65536)));
          if (!header && size > 65536 && size <= imageLimit && /\.jpe?g$/.test(fileName))
            header = imageHeader(yield* readMediaFileHeader(file, media, size));
          return header && describe(dest.relative, fileName, header, size);
        }).pipe(
          Effect.scoped,
          Effect.orElseSucceed(() => null),
        );
        if (item) items.push(item);
      }
    }
    return {
      module,
      directoryRelativePath: dest.relative,
      items,
    } satisfies AndroidPreviewDebugBackgroundList;
  }, Effect.catchTags(storageErrors));

  const removeDebugBackground = Effect.fn("AndroidPreviewService.removeDebugBackground")(
    function* (request: AndroidPreviewDeleteDebugBackgroundRequest) {
      if (!managed.test(request.fileName)) return yield* new BackgroundError({ reason: "path" });
      const dest = yield* target(request.threadId, request.module);
      const file = path.join(dest.directory, request.fileName);
      if (!(yield* dest.check(false)) || !(yield* regularFile(file))) return { deleted: false };
      yield* fs.remove(file);
      return { deleted: true };
    },
    lock.withPermit,
    Effect.catchTags(storageErrors),
  );
  return { extractBackgrounds, importDebugBackground, listDebugBackgrounds, removeDebugBackground };
});
