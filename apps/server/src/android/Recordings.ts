import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export class RecordingError extends Schema.TaggedError<RecordingError>()("RecordingError", {
  reason: Schema.Literals(["unsupported", "too_large", "invalid", "storage", "upload"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return "Android recording failed (" + this.reason + ").";
  }
}

export interface Upload {
  contentType: string;
  name: string | null;
  transcode: string | null;
  length: string | undefined;
  body: Stream.Stream<Uint8Array, unknown>;
}

const limit = 200 * 1024 * 1024;
export const writer = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.join(stateDir, "android-recordings");
  return Effect.fn("Recordings.save")(
    function* (input: Upload, ffmpeg: string | undefined) {
      const type = input.contentType.split(";")[0]?.trim().toLowerCase();
      if (type !== "video/mp4" && type !== "video/webm")
        return yield* new RecordingError({ reason: "unsupported" });
      const stem = input.name ?? "preview";
      if (
        !/^[a-zA-Z0-9_-]{1,80}$/.test(stem) ||
        (input.transcode !== null && !["auto", "never"].includes(input.transcode))
      )
        return yield* new RecordingError({ reason: "invalid" });
      if (Number(input.length) > limit) return yield* new RecordingError({ reason: "too_large" });
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const temp = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".upload-" });
      const extension = type === "video/mp4" ? ".mp4" : ".webm";
      const original = path.join(temp, "input" + extension);
      let sizeBytes = 0;
      yield* input.body.pipe(
        Stream.mapError((cause) => new RecordingError({ reason: "upload", cause })),
        Stream.tap((chunk) => {
          sizeBytes += chunk.byteLength;
          return sizeBytes > limit
            ? Effect.fail(new RecordingError({ reason: "too_large" }))
            : Effect.void;
        }),
        Stream.run(fs.sink(original, { flag: "wx", mode: 0o600 })),
      );
      if (!sizeBytes || (input.length !== undefined && Number(input.length) !== sizeBytes))
        return yield* new RecordingError({ reason: "invalid" });
      const stamp = DateTime.formatIso(
        DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
      ).replaceAll(":", "-");
      const base = stem + "-" + stamp + "-" + (yield* random.uuidV4());
      const warnings: string[] = [];
      const converted = path.join(temp, "output.mp4");
      let transcoded = false;
      if (input.transcode !== "never") {
        if (!ffmpeg) warnings.push("ffmpeg is unavailable. Saved the original recording.");
        else {
          const codec =
            type === "video/mp4" ? ["-c", "copy"] : ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
          const result = yield* runner
            .run({
              command: ffmpeg,
              args: [
                "-nostdin",
                "-v",
                "error",
                "-f",
                type === "video/mp4" ? "mov" : "matroska",
                "-i",
                original,
                ...codec,
                "-movflags",
                "+faststart",
                converted,
              ],
              timeout: "5 minutes",
            })
            .pipe(Effect.orElseSucceed(() => null));
          const info =
            result?.code === 0
              ? yield* fs.stat(converted).pipe(Effect.orElseSucceed(() => null))
              : null;
          if (info && info.size > 0) {
            transcoded = true;
            sizeBytes = Number(info.size);
          } else warnings.push("ffmpeg conversion failed. Saved the original recording.");
        }
      }
      const fileName = base + (transcoded ? ".mp4" : extension);
      const target = path.join(directory, fileName);
      yield* fs.rename(transcoded ? converted : original, target);
      return {
        path: target,
        directory,
        fileName,
        mimeType: transcoded ? "video/mp4" : type,
        sizeBytes,
        transcoded,
        warnings,
      };
    },
    Effect.scoped,
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(new RecordingError({ reason: "storage", cause })),
    }),
  );
});
