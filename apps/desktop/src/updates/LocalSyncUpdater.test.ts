// oxlint-disable effecttsgo/node-builtin-import -- Creates a temp executable stub script to test the child-process updater lifecycle.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as LocalSyncUpdater from "./LocalSyncUpdater.ts";

describe("LocalSyncUpdater", () => {
  it("parses upstream release and built app binary from --check output", () => {
    const parsed = LocalSyncUpdater.parseLocalSyncCheckOutput(
      [
        "[t3-sync-install 12:41:07] Checking latest official release tag from upstream...",
        "Latest upstream release: v0.1.17",
        "Local repo branch:       feat/android-compose-preview (base tag: v0.1.16)",
        "Installed app:           version=0.1.16 team=not set commit=49dc6219be31",
        "Built app binary:        /tmp/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
      ].join("\n"),
    );
    assert.deepStrictEqual(parsed, {
      latestVersion: "0.1.17",
      builtAppBinary: "/tmp/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
    });
  });

  it("maps script log milestones to monotonic progress percentages", () => {
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress(
        "[t3-sync-install] Fetching upstream tag v0.1.17...",
      ),
      15,
    );
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress("[t3-sync-install] Rebasing branch..."),
      30,
    );
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress(
        "[t3-sync-install] Syncing dependencies with vp i...",
      ),
      45,
    );
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress(
        "[t3-sync-install] Building macOS arm64 desktop app for v0.1.17...",
      ),
      75,
    );
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress(
        "[desktop-artifact] Validated macOS payload (1 app bundle(s)).",
      ),
      96,
    );
    assert.strictEqual(
      LocalSyncUpdater.inferLocalSyncBuildProgress(
        "[t3-sync-install] Build complete (--build-only): /tmp/app",
      ),
      100,
    );
  });

  it.effect("checks, builds with progress, and launches detached install via stub script", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-local-sync-test-"));
        const builtBinary = NodePath.join(tmpDir, "fake-app-binary");
        const installMarker = NodePath.join(tmpDir, "install-called.txt");
        const scriptPath = NodePath.join(tmpDir, "t3-sync-install");
        NodeFS.writeFileSync(builtBinary, "#!/bin/sh\n", { mode: 0o755 });
        NodeFS.writeFileSync(
          scriptPath,
          [
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            'case "${1:-}" in',
            "  --check)",
            '    echo "Latest upstream release: v0.1.17"',
            `    echo "Built app binary:        ${builtBinary}"`,
            "    ;;",
            "  --build-only)",
            '    echo "[t3-sync-install] Fetching upstream tag v0.1.17..."',
            '    echo "[t3-sync-install] Syncing dependencies with vp i..."',
            '    echo "[t3-sync-install] Building macOS arm64 desktop app for v0.1.17..."',
            '    echo "[t3-sync-install] Build complete (--build-only): fake"',
            "    ;;",
            "  --install-only)",
            `    echo "$@" > "${installMarker}"`,
            "    ;;",
            "esac",
          ].join("\n"),
          { mode: 0o755 },
        );

        let quitCalled = false;
        const available: Array<unknown> = [];
        const progress: Array<number> = [];
        const downloaded: Array<unknown> = [];

        try {
          const updater = LocalSyncUpdater.make({
            scriptPath,
            currentVersion: "0.1.16",
            homeDirectory: tmpDir,
            requestQuit: () => {
              quitCalled = true;
            },
          });

          yield* updater.on("update-available", (info) => {
            available.push(info);
          });
          yield* updater.on("download-progress", (info) => {
            progress.push((info as { percent: number }).percent);
          });
          yield* updater.on("update-downloaded", (info) => {
            downloaded.push(info);
          });

          yield* updater.checkForUpdates;
          assert.strictEqual(available.length, 1);
          assert.strictEqual((available[0] as { version: string }).version, "0.1.17");

          yield* updater.downloadUpdate;
          assert.isTrue(progress.includes(15));
          assert.isTrue(progress.includes(45));
          assert.isTrue(progress.includes(75));
          assert.isTrue(progress.includes(100));
          assert.deepStrictEqual(downloaded, [{ version: "0.1.17", downloadedFile: builtBinary }]);

          yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          assert.isTrue(quitCalled);

          yield* Effect.promise(() =>
            expect.poll(() => NodeFS.existsSync(installMarker), { timeout: 2000 }).toBe(true),
          );
          assert.strictEqual(
            NodeFS.readFileSync(installMarker, "utf8").trim(),
            "--install-only --delay 1",
          );
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
    ),
  );

  it.effect("emits update-not-available when upstream matches current version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-local-sync-same-"));
        const scriptPath = NodePath.join(tmpDir, "t3-sync-install");
        NodeFS.writeFileSync(
          scriptPath,
          '#!/usr/bin/env bash\necho "Latest upstream release: v0.1.16"\n',
          { mode: 0o755 },
        );
        let notAvailableCount = 0;
        try {
          const updater = LocalSyncUpdater.make({
            scriptPath,
            currentVersion: "0.1.16",
            homeDirectory: tmpDir,
          });
          yield* updater.on("update-not-available", () => {
            notAvailableCount += 1;
          });
          yield* updater.checkForUpdates;
          assert.strictEqual(notAvailableCount, 1);
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
    ),
  );
});
