// oxlint-disable effecttsgo/node-builtin-import -- Spawns the local t3-sync-install script and detaches the post-quit swapper.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";

const LOCAL_SYNC_SCRIPT_RELATIVE_PATH = [".local", "bin", "t3-sync-install"] as const;
const CHECK_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 20 * 60_000;
const MAX_ERROR_TAIL_LINES = 16;

export interface LocalSyncCheckResult {
  readonly latestVersion: string;
  readonly builtAppBinary: string | null;
}

export function parseLocalSyncCheckOutput(stdout: string): LocalSyncCheckResult | null {
  const versionMatch = /^Latest upstream release:\s*v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\s*$/m.exec(
    stdout,
  );
  if (!versionMatch?.[1]) {
    return null;
  }
  const binaryMatch = /^Built app binary:\s*(.+?)\s*$/m.exec(stdout);
  return {
    latestVersion: versionMatch[1],
    builtAppBinary: binaryMatch?.[1] || null,
  };
}

export function inferLocalSyncBuildProgress(line: string): number | null {
  if (/Fetching\s+\S+\s+tag\b/i.test(line)) return 15;
  if (/Rebasing\b|already based on\b/i.test(line)) return 30;
  if (/Syncing dependencies/i.test(line)) return 45;
  if (/Verifying i18n/i.test(line)) return 60;
  if (/Building macOS arm64 desktop app/i.test(line)) return 75;
  if (/Staging release app|Building mac\/dir/i.test(line)) return 88;
  if (/Validated macOS payload/i.test(line)) return 96;
  if (/Build complete/i.test(line)) return 100;
  return null;
}

export const resolveScriptPath = Effect.fn("LocalSyncUpdater.resolveScriptPath")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  homeDirectory: string,
) {
  const scriptPath = path.join(homeDirectory, ...LOCAL_SYNC_SCRIPT_RELATIVE_PATH);
  const exists = yield* fileSystem.exists(scriptPath).pipe(Effect.orElseSucceed(() => false));
  return exists ? Option.some(scriptPath) : Option.none<string>();
});

export interface LocalSyncUpdaterOptions {
  readonly scriptPath: string;
  readonly currentVersion: string;
  readonly homeDirectory: string;
  readonly requestQuit?: () => void;
}

function defaultRequestQuit(): Effect.Effect<void> {
  return Effect.sleep(Duration.millis(100)).pipe(
    Effect.andThen(
      Effect.promise(() =>
        import("electron")
          .then((electron) => {
            electron.app?.quit();
          })
          .catch(() => {}),
      ),
    ),
    Effect.forkDetach,
    Effect.asVoid,
  );
}

function execFileStdout(
  file: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || stdout.trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function runBuildScript(
  scriptPath: string,
  version: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(scriptPath, ["--build-only", "--tag", `v${version}`], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: BUILD_TIMEOUT_MS,
      killSignal: "SIGTERM",
    });
    let currentPercent = 5;
    onProgress(currentPercent);

    const tailLines: Array<string> = [];
    let buffer = "";
    const handleChunk = (chunk: Buffer | string) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        tailLines.push(line);
        if (tailLines.length > MAX_ERROR_TAIL_LINES) tailLines.shift();
        const milestone = inferLocalSyncBuildProgress(line);
        if (milestone !== null && milestone > currentPercent) {
          currentPercent = milestone;
          onProgress(currentPercent);
        }
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);

    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (buffer.trim()) {
        tailLines.push(buffer.trim());
      }
      if (code === 0) {
        if (currentPercent < 100) onProgress(100);
        resolve();
        return;
      }
      const detail =
        tailLines.slice(-4).join(" | ") ||
        (signal ? `terminated by ${signal}` : `exit code ${String(code)}`);
      reject(new Error(`Local sync build failed for v${version}: ${detail}`));
    });
  });
}

export function make(options: LocalSyncUpdaterOptions): ElectronUpdater.ElectronUpdater["Service"] {
  const listeners = new Map<string, Set<(...args: Array<unknown>) => void>>();
  let channel = "latest";
  let allowDowngrade = false;
  let pendingVersion: string | null = null;
  let builtAppBinary: string | null = null;
  const requestQuit = options.requestQuit
    ? () => Effect.sync(options.requestQuit!)
    : defaultRequestQuit;

  const emit = (eventName: string, ...args: Array<unknown>) => {
    const handlers = listeners.get(eventName);
    if (!handlers) return;
    for (const handler of handlers) {
      handler(...args);
    }
  };

  return ElectronUpdater.ElectronUpdater.of({
    setFeedURL: Effect.fn("LocalSyncUpdater.setFeedURL")(() => Effect.void),
    setAutoDownload: Effect.fn("LocalSyncUpdater.setAutoDownload")(() => Effect.void),
    setAutoInstallOnAppQuit: Effect.fn("LocalSyncUpdater.setAutoInstallOnAppQuit")(
      () => Effect.void,
    ),
    setChannel: Effect.fn("LocalSyncUpdater.setChannel")(function (nextChannel) {
      return Effect.sync(() => {
        channel = nextChannel;
      });
    }),
    setAllowPrerelease: Effect.fn("LocalSyncUpdater.setAllowPrerelease")(() => Effect.void),
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: Effect.fn("LocalSyncUpdater.setAllowDowngrade")(function (value) {
      return Effect.sync(() => {
        allowDowngrade = value;
      });
    }),
    setFullChangelog: Effect.fn("LocalSyncUpdater.setFullChangelog")(() => Effect.void),
    setDisableDifferentialDownload: Effect.fn("LocalSyncUpdater.setDisableDifferentialDownload")(
      () => Effect.void,
    ),
    checkForUpdates: Effect.suspend(() =>
      Effect.tryPromise({
        try: async () => {
          emit("checking-for-update");
          const stdout = await execFileStdout(options.scriptPath, ["--check"], CHECK_TIMEOUT_MS);
          const parsed = parseLocalSyncCheckOutput(stdout);
          if (parsed === null) {
            throw new Error("Could not parse latest release version from t3-sync-install --check.");
          }
          builtAppBinary = parsed.builtAppBinary;
          const cmp = compareSemverVersions(parsed.latestVersion, options.currentVersion);
          const shouldOffer = channel === "latest" && (cmp > 0 || (allowDowngrade && cmp !== 0));
          if (shouldOffer) {
            pendingVersion = parsed.latestVersion;
            emit("update-available", {
              version: parsed.latestVersion,
              releaseNotes: `- Sync official v${parsed.latestVersion} while keeping local Android Preview features (via t3-sync-install).`,
            });
          } else {
            pendingVersion = null;
            emit("update-not-available");
          }
        },
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({ channel, cause }),
      }),
    ),
    downloadUpdate: Effect.suspend(() =>
      Effect.tryPromise({
        try: async () => {
          const targetVersion = pendingVersion;
          if (targetVersion === null) {
            throw new Error("No upstream release is pending for local sync build.");
          }
          await runBuildScript(options.scriptPath, targetVersion, (percent) => {
            emit("download-progress", { percent });
          });
          emit("update-downloaded", {
            version: targetVersion,
            ...(builtAppBinary ? { downloadedFile: builtAppBinary } : {}),
          });
        },
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({ channel, cause }),
      }),
    ),
    quitAndInstall: Effect.fn("LocalSyncUpdater.quitAndInstall")(function ({
      isSilent,
      isForceRunAfter,
    }) {
      return Effect.try({
        try: () => {
          if (builtAppBinary !== null && !NodeFS.existsSync(builtAppBinary)) {
            throw new Error(`Built app binary not found at ${builtAppBinary}.`);
          }
          const backupDir = NodePath.join(options.homeDirectory, ".t3-backup");
          NodeFS.mkdirSync(backupDir, { recursive: true });
          const logPath = NodePath.join(backupDir, "last-install.log");
          const logFd = NodeFS.openSync(logPath, "w");
          try {
            const child = NodeChildProcess.spawn(
              options.scriptPath,
              ["--install-only", "--delay", "1"],
              {
                detached: true,
                stdio: ["ignore", logFd, logFd],
              },
            );
            child.unref();
          } finally {
            NodeFS.closeSync(logFd);
          }
        },
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      }).pipe(Effect.andThen(requestQuit()));
    }),
    on: Effect.fn("LocalSyncUpdater.on")(function (eventName, listener) {
      const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
      return Effect.acquireRelease(
        Effect.sync(() => {
          let set = listeners.get(eventName);
          if (!set) {
            set = new Set();
            listeners.set(eventName, set);
          }
          set.add(untypedListener);
        }),
        () =>
          Effect.sync(() => {
            listeners.get(eventName)?.delete(untypedListener);
          }),
      ).pipe(Effect.asVoid);
    }),
  });
}
