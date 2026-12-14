import type { AndroidPreviewHandoff } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { openMediaFile } from "../assets/MediaFile.ts";

const types = new Map(
  Object.entries({
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
  }),
);
const rootLabel = "~/Documents/workspace/design-handoff/android/current";
const mirrorRoots = [
  "Documents/workspace/design-handoff/android/current",
  "Documents/workspace/design-handoff/shared-docs/current",
] as const;
const filesPrefix = "/api/android-preview/handoff/files/";
const hour = 60 * 60 * 1000;
const readmeMaxBytes = 128 * 1024;

function decodeSegments(encoded: string) {
  try {
    const parts = encoded.split("/").map(decodeURIComponent);
    return parts.some((p) => !p || p.startsWith(".") || /[\\/:\0]/.test(p)) ? null : parts;
  } catch {
    return null;
  }
}

export const grants = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const tokens = new Map<string, { directory: string; expires: number }>();
  const list = Effect.fn("DesignHandoff.list")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const active = new Map<string, string>();
    for (const [token, grant] of tokens) {
      if (grant.expires <= now) tokens.delete(token);
      else if (grant.expires >= now + hour) active.set(grant.directory, token);
    }
    const demos: AndroidPreviewHandoff["demos"][number][] = [];
    const root = yield* fs
      .realPath(path.join(home, rootLabel.slice(2)))
      .pipe(Effect.orElseSucceed(() => null));
    if (!root) return { available: false, rootLabel, demos };
    const entries = yield* fs
      .glob("**/*.{html,htm,HTML,HTM}", { root })
      .pipe(Effect.orElseSucceed(() => null));
    if (!entries) return { available: false, rootLabel, demos };
    for (const relativePath of entries) {
      const parts = relativePath.split("/");
      const directory = parts.length === 1 ? root : path.join(root, parts.shift() ?? "");
      const token = active.get(directory) ?? (yield* random.uuidV4());
      const expires = tokens.get(token)?.expires ?? now + 2 * hour;
      tokens.set(token, { directory, expires });
      active.set(directory, token);
      demos.push({
        id: relativePath,
        title: relativePath.replace(/\/index\.html?$/i, "").replace(/\.html?$/i, ""),
        relativePath,
        url: filesPrefix + token + "/" + parts.map(encodeURIComponent).join("/"),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expires)),
      });
    }
    return { available: true, rootLabel, demos };
  });
  const open = Effect.fn("DesignHandoff.open")(function* (token: string, encoded: string) {
    const grant = tokens.get(token);
    if (!grant || grant.expires <= (yield* Clock.currentTimeMillis)) return null;
    const parts = decodeSegments(encoded);
    if (!parts) return null;
    const file = path.join(grant.directory, ...parts);
    const contentType = types.get(path.extname(file).toLowerCase());
    if (!contentType) return null;
    // openMediaFile checks the entire canonical path, including the granted directory.
    const media = yield* openMediaFile(file).pipe(Effect.orElseSucceed(() => null));
    return media ? { media, contentType } : null;
  });
  const grantDirectory = Effect.fn("DesignHandoff.grantDirectory")(function* (directory: string) {
    const now = yield* Clock.currentTimeMillis;
    for (const [token, grant] of tokens) {
      if (grant.expires <= now) tokens.delete(token);
      else if (grant.directory === directory && grant.expires >= now + hour) return token;
    }
    const token = yield* random.uuidV4();
    tokens.set(token, { directory, expires: now + 2 * hour });
    return token;
  });
  const demo = Effect.fn("DesignHandoff.demo")(function* (id: string) {
    const entry = (yield* list()).demos.find((item) => item.id === id);
    if (!entry) return null;
    const token = entry.url.slice(filesPrefix.length).split("/", 1)[0]!;
    return {
      url: entry.url,
      prefix: filesPrefix + token + "/",
      validPath: (relative: string) => decodeSegments(relative) !== null,
      open: (relative: string) => open(token, relative),
    };
  });
  const mirror = Effect.fn("DesignHandoff.mirror")(function* (url: URL) {
    const rawPath = url.pathname.replace(/^\/+/, "");
    const relativePath = !rawPath || rawPath.endsWith("/") ? rawPath + "index.html" : rawPath;
    if (decodeSegments(relativePath) === null) return null;
    const originNeedle = url.origin.toLowerCase();
    const hostSlug = url.hostname.split(".")[0]?.toLowerCase() ?? "";
    for (const relRoot of mirrorRoots) {
      const root = yield* fs
        .realPath(path.join(home, relRoot))
        .pipe(Effect.orElseSucceed(() => null));
      if (!root) continue;
      const entries = yield* fs
        .readDirectory(root)
        .pipe(Effect.orElseSucceed(() => [] as string[]));
      for (const name of entries.sort()) {
        if (name.startsWith(".")) continue;
        const directory = yield* fs
          .realPath(path.join(root, name))
          .pipe(Effect.orElseSucceed(() => null));
        if (!directory) continue;
        const readmePath = path.join(directory, "README.md");
        const readmeText = yield* fs.stat(readmePath).pipe(
          Effect.flatMap((info) =>
            info.type === "File" && info.size <= BigInt(readmeMaxBytes)
              ? fs.readFileString(readmePath)
              : Effect.succeed(""),
          ),
          Effect.orElseSucceed(() => ""),
        );
        const matches =
          readmeText.toLowerCase().includes(originNeedle) ||
          (hostSlug.length > 0 && name.toLowerCase() === hostSlug);
        if (!matches) continue;
        const token = yield* grantDirectory(directory);
        const opened = yield* open(token, relativePath).pipe(
          Effect.scoped,
          Effect.orElseSucceed(() => null),
        );
        if (!opened) continue;
        const prefix = filesPrefix + token + "/";
        return {
          url: prefix + relativePath.split("/").map(encodeURIComponent).join("/"),
          prefix,
          relativePath,
          validPath: (relative: string) => decodeSegments(relative) !== null,
          open: (relative: string) => open(token, relative),
        };
      }
    }
    return null;
  });
  return { list, open, demo, mirror };
});
