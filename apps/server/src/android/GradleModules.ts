import type { AndroidPreviewModule } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

type Kind = AndroidPreviewModule["kind"];
const withoutComments = (source: string) =>
  source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (value) =>
    value.startsWith("/") ? value.replace(/[^\n]/g, " ") : value,
  );

function pluginKind(source: string, aliases: Map<string, string>, kinds: Map<string, Kind>) {
  for (const match of source.matchAll(
    /\b(?:(?:id|apply\s+plugin\s*:|pluginManager\.apply|apply\s*\(\s*plugin\s*=)\s*\(?\s*["']([^"']+)["']\s*\)?|alias\s*\(\s*libs\.plugins\.([\w.]+)\s*\))/g,
  )) {
    if (
      /^\s*(?:version\s+(?:"[^"]*"|'[^']*'|[^\s;]+)\s*)?apply\s*(?:\(\s*)?false\b/.test(
        source.slice(match.index + match[0].length),
      )
    )
      continue;
    const kind = kinds.get(match[1] ?? aliases.get(match[2] ?? "") ?? "");
    if (kind) return kind;
  }
  return undefined;
}

export const scan = Effect.fn("GradleModules.scan")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Static discovery never evaluates repository code, even for included builds.
  const read = Effect.fnUntraced(
    function* (file: string) {
      const canonical = yield* fs.realPath(file);
      if (!isWithinRoot(path, canonical, root)) return null;
      const info = yield* fs.stat(canonical);
      if (info.type !== "File" || info.size > 2 * 1024 * 1024) return null;
      return withoutComments(yield* fs.readFileString(canonical));
    },
    Effect.orElseSucceed(() => null),
  );
  const script = Effect.fnUntraced(function* (dir: string, name: string) {
    return (
      (yield* read(path.join(dir, name + ".gradle.kts"))) ??
      (yield* read(path.join(dir, name + ".gradle")))
    );
  });
  const settings = yield* script(root, "settings");
  const build = yield* script(root, "build");
  if (settings === null && build === null)
    return { isGradle: false, isAndroid: false, defaultModule: null, modules: [] };
  const aliases = new Map<string, string>();
  const kinds = new Map<string, Kind>([
    ["com.android.application", "application"],
    ["com.android.library", "library"],
  ]);
  const catalog = yield* read(path.join(root, "gradle/libs.versions.toml"));
  const plugins = catalog?.split(/^\s*\[plugins\]\s*$/m)[1]?.split(/^\s*\[/m)[0] ?? "";
  for (const [, alias, id] of plugins.matchAll(
    /^\s*([\w.-]+)\s*=\s*(?:\{[^}]*?\bid\s*=\s*)?["']([^"':]+)(?::[^"']*)?["']/gm,
  )) {
    if (alias && id) aliases.set(alias.replace(/[-_]/g, "."), id);
  }
  for (const [, dir] of (settings ?? "").matchAll(/\bincludeBuild\s*\(?\s*["']([^"']+)["']/g)) {
    if (!dir) continue;
    const base = yield* fs.realPath(path.resolve(root, dir)).pipe(Effect.orElseSucceed(() => null));
    if (!base || !isWithinRoot(path, base, root)) continue;
    const files = yield* fs
      .glob(
        [
          "**/build.gradle{,.kts}",
          "**/src/main/**/*.{gradle.kts,gradle,kt,java}",
          "!**/build",
          "!**/node_modules",
        ],
        { root: base },
      )
      .pipe(Effect.orElseSucceed(() => []));
    const implementations = new Map<string, string>();
    const classes = new Map<string, Kind>();
    for (const file of files) {
      const text = yield* read(path.join(base, file));
      if (!text) continue;
      for (const [, literal, alias, implementation] of text.matchAll(
        /\bid\s*=\s*(?:["']([^"']+)["']|libs\.plugins\.([\w.]+)\.get\(\)\.pluginId)[^{}]*?\bimplementationClass\s*=\s*["']([^"']+)["']/g,
      )) {
        const id = literal ?? aliases.get(alias ?? "");
        if (id && implementation) implementations.set(implementation, id);
      }
      const kind = pluginKind(text, aliases, kinds);
      if (!kind) continue;
      if (file.endsWith(".gradle.kts") || file.endsWith(".gradle")) {
        kinds.set(path.basename(file).replace(/\.gradle(?:\.kts)?$/, ""), kind);
      } else {
        const pkg = text.match(/\bpackage\s+([\w.]+)/)?.[1];
        const name = path.parse(file).name;
        classes.set(pkg ? pkg + "." + name : name, kind);
      }
    }
    for (const [name, id] of implementations) {
      const kind = classes.get(name);
      if (kind) kinds.set(id, kind);
    }
  }
  const dirs = new Map([[":", "."]]);
  for (const [, group, single] of (settings ?? "").matchAll(
    /\binclude\b\s*(?:\(([^)]*)\)|([^\n;]+))/g,
  )) {
    for (const [, value] of (group ?? single ?? "").matchAll(/["']:?([\w.-]+(?::[\w.-]+)*)["']/g)) {
      if (value) dirs.set(":" + value, value.replaceAll(":", "/"));
    }
  }
  for (const [, id, dir] of (settings ?? "").matchAll(
    /project\s*\(\s*["'](:[^"']+)["']\s*\)\s*\.projectDir\s*=\s*(?:(?:new\s+)?[Ff]ile\s*\(\s*(?:\w+\s*,\s*)?|(?:rootDir|settingsDir)\.resolve\(\s*)["']([^"']+)["']/g,
  )) {
    if (id && dir && dirs.has(id)) dirs.set(id, dir);
  }
  const found = yield* Effect.forEach(
    dirs,
    ([id, dir]) =>
      Effect.gen(function* () {
        const absolute = yield* fs
          .realPath(path.resolve(root, dir))
          .pipe(Effect.orElseSucceed(() => null));
        if (!absolute || !isWithinRoot(path, absolute, root)) return null;
        const source = id === ":" ? build : yield* script(absolute, "build");
        const kind = source && pluginKind(source, aliases, kinds);
        return kind
          ? {
              id,
              relativeDir: path.relative(root, absolute).split(path.sep).join("/") || ".",
              kind,
            }
          : null;
      }),
    { concurrency: 8 },
  );
  const modules = found.filter((m) => m !== null);
  const defaultModule =
    modules.find((m) => m.id === ":app" && m.kind === "application") ??
    modules.find((m) => m.kind === "application") ??
    modules[0];
  return {
    isGradle: true,
    isAndroid: modules.length > 0,
    defaultModule: defaultModule?.id ?? null,
    modules,
  };
});

export const sourceFiles = Effect.fn("GradleModules.sourceFiles")(function* (
  root: string,
  dir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* fs
    .glob([dir ? "src/**/*.{kt,java}" : "**/src/**/*.{kt,java}", "!**/build", "!**/node_modules"], {
      root: dir ?? root,
    })
    .pipe(Effect.orElseSucceed(() => []));
  return files.map((file) =>
    path
      .relative(root, path.join(dir ?? root, file))
      .split(path.sep)
      .join("/"),
  );
});

export const locations = Effect.fn("GradleModules.locations")(function* (
  root: string,
  dir: string,
  methods: ReadonlyArray<string>,
  changed: Set<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* sourceFiles(root, dir);
  const targets = new Set(methods);
  const owners = new Set(methods.map((fqn) => fqn.split(".").at(-2)));
  const scanClasses = [...owners].some((owner) => !owner?.endsWith("Kt"));
  const candidates = files
    .filter((file) => {
      const name = path.parse(file).name;
      return (
        scanClasses ||
        changed.has(file) ||
        owners.has(name) ||
        owners.has(name.charAt(0).toUpperCase() + name.slice(1) + "Kt")
      );
    })
    .sort((a, b) => Number(changed.has(b)) - Number(changed.has(a)));
  const result = new Map<string, { sourcePath: string; sourceLine: number } | null>();
  yield* Effect.forEach(
    candidates,
    (file) =>
      Effect.gen(function* () {
        const fullPath = path.join(root, file);
        const info = yield* fs.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
        if (!info || info.type !== "File" || info.size > 4 * 1024 * 1024) return;
        const text = withoutComments(
          yield* fs.readFileString(fullPath).pipe(Effect.orElseSucceed(() => "")),
        );
        const pkg = text.match(/^\s*package\s+([\w.]+)/m)?.[1];
        const name = path.parse(file).name;
        const facade =
          text.match(/@file:JvmName\("([^"]+)"\)/)?.[1] ??
          name.charAt(0).toUpperCase() + name.slice(1) + "Kt";
        let preview = false;
        const classes: string[] = [];
        let pending = "";
        for (const match of text.matchAll(
          /"(?:\\.|[^"\\])*"|@(?:[\w.]+\.)?Preview\b|\b(?:class|object|interface)\s+(\w+)|[{}]|\b(?:fun|void)\s+(?:\w+\.)?(\w+)\s*\(/g,
        )) {
          const [token, owner, method] = match;
          if (token.startsWith("@")) preview = true;
          else if (owner) pending = owner;
          else if (token === "{") {
            classes.push(pending);
            pending = "";
            preview = false;
          } else if (token === "}") classes.pop();
          else if (method && preview) {
            preview = false;
            const fqn = [pkg, classes.filter(Boolean).join("$") || facade, method]
              .filter(Boolean)
              .join(".");
            if (targets.has(fqn))
              result.set(
                fqn,
                result.has(fqn)
                  ? null
                  : { sourcePath: file, sourceLine: text.slice(0, match.index).split("\n").length },
              );
          }
        }
      }),
    { concurrency: 8, discard: true },
  );
  return result;
});
