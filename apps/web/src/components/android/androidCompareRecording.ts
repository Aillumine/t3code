import { msg } from "gt-react";

import { m } from "~/i18n/messages";

/**
 * Records the side-by-side comparison stage with the browser's own tab capture. Imperative on
 * purpose: React components only start a recording and receive the finished blob.
 */

export type RecordingStrategy = "restriction" | "crop" | "canvas";

export type RecordingSupport =
  | { readonly supported: true; readonly strategy: RecordingStrategy }
  | { readonly supported: false; readonly reason: "desktop" | "browser" };

export interface RecordedComparisonBlob {
  readonly blob: Blob;
  readonly mimeType: string;
  readonly extension: "mp4" | "webm";
  readonly durationMs: number;
}

export interface ComparisonRecordingHandle {
  readonly strategy: RecordingStrategy;
  readonly stop: () => Promise<RecordedComparisonBlob>;
}

export type ComparisonRecordingStart =
  | { readonly ok: true; readonly handle: ComparisonRecordingHandle }
  | { readonly ok: false; readonly reason: "cancelled" | "failed"; readonly message: string };

interface CropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly outWidth: number;
  readonly outHeight: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

interface ElementTargetFactory {
  readonly fromElement: (element: Element) => Promise<unknown>;
}

interface RecordingScope {
  readonly desktopBridge?: unknown;
  readonly navigator?: { readonly mediaDevices?: { readonly getDisplayMedia?: unknown } };
  readonly MediaRecorder?: unknown;
  readonly RestrictionTarget?: unknown;
  readonly CropTarget?: unknown;
}

/** Element Capture and Region Capture are Chromium-only and missing from the DOM typings. */
interface TargetableTrack extends MediaStreamTrack {
  readonly restrictTo?: (target: unknown) => Promise<void>;
  readonly cropTo?: (target: unknown) => Promise<void>;
}

interface TabCaptureOptions extends DisplayMediaStreamOptions {
  readonly video: MediaTrackConstraints & { readonly cursor?: "always" | "motion" | "never" };
  readonly preferCurrentTab: boolean;
  readonly selfBrowserSurface: "include" | "exclude";
  readonly surfaceSwitching: "include" | "exclude";
  readonly monitorTypeSurfaces: "include" | "exclude";
}

// H.264 MP4 first: Feishu and most chat apps play it inline; WebM is the fallback.
const MIME_TYPES = [
  "video/mp4;codecs=avc1.640033",
  "video/mp4;codecs=avc1.42E01E",
  "video/mp4",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];
const FRAME_RATE = 30;
const VIDEO_BITS_PER_SECOND = 8_000_000;
const TIMESLICE_MS = 1_000;
const WARN_AFTER_MS = 9 * 60_000;
const LIMIT_MS = 10 * 60_000;
const FALLBACK_FRAME_MS = 33;
// A detached <video> may never present a frame; this keeps the canvas fed anyway.
const FRAME_WATCHDOG_MS = 100;

const isElementTargetFactory = (value: unknown): value is ElementTargetFactory =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  "fromElement" in value &&
  typeof value.fromElement === "function";

function browserScope(): RecordingScope | undefined {
  return typeof window === "undefined" ? undefined : window;
}

export function detectRecordingSupport(scope = browserScope()): RecordingSupport {
  if (scope === undefined) return { supported: false, reason: "browser" };
  // Electron keeps its own capture flow; this build records in Chrome or Edge only.
  if ("desktopBridge" in scope && scope.desktopBridge !== undefined) {
    return { supported: false, reason: "desktop" };
  }
  if (
    typeof scope.navigator?.mediaDevices?.getDisplayMedia !== "function" ||
    typeof scope.MediaRecorder !== "function"
  ) {
    return { supported: false, reason: "browser" };
  }
  const strategy = isElementTargetFactory(scope.RestrictionTarget)
    ? "restriction"
    : isElementTargetFactory(scope.CropTarget)
      ? "crop"
      : "canvas";
  return { supported: true, strategy };
}

export function pickRecordingMimeType(
  isTypeSupported: (mimeType: string) => boolean = (mimeType) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
): string | undefined {
  return MIME_TYPES.find((mimeType) => isTypeSupported(mimeType));
}

/** H.264 needs even frame sizes; never below 2. */
export function roundEvenDimension(value: number): number {
  if (!Number.isFinite(value)) return 2;
  return Math.max(2, Math.round(value / 2) * 2);
}

const floorEven = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * The region of a captured tab frame that shows `rect`, in frame pixels. The tab frame is the
 * viewport scaled by the device pixel ratio (or by the browser's own downscale), so both axes scale
 * by the frame-to-viewport ratio. The result stays inside the frame and has even dimensions.
 */
export function cropRectForElement(
  rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  },
  viewport: Size,
  trackSize: Size,
): CropRect {
  const scaleX = trackSize.width / Math.max(1, viewport.width);
  const scaleY = trackSize.height / Math.max(1, viewport.height);
  const sx = clamp(Math.round(rect.left * scaleX), 0, Math.max(0, trackSize.width - 2));
  const sy = clamp(Math.round(rect.top * scaleY), 0, Math.max(0, trackSize.height - 2));
  const right = clamp(Math.round((rect.left + rect.width) * scaleX), sx, trackSize.width);
  const bottom = clamp(Math.round((rect.top + rect.height) * scaleY), sy, trackSize.height);
  const sw = floorEven(right - sx);
  const sh = floorEven(bottom - sy);
  return { sx, sy, sw, sh, outWidth: sw, outHeight: sh };
}

/** `MM:SS` for a recording's elapsed whole seconds. */
export function formatRecordingClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  return `${String(minutes).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}

/** A file stem the environment accepts: letters, digits, `-` and `_`, at most 80 characters. */
export function recordingFileStem(label: string): string {
  const slug = label
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return `compare${slug ? `-${slug}` : ""}`.slice(0, 80).replace(/-$/, "");
}

export function downloadRecording(url: string, fileName: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return String(cause);
}

const isCancelled = (cause: unknown) =>
  cause instanceof DOMException &&
  (cause.name === "NotAllowedError" || cause.name === "AbortError");

const stopStream = (stream: MediaStream) => {
  for (const track of stream.getTracks()) track.stop();
};

/** Restricts or crops the tab track to the stage in place; null when neither applies. */
async function targetTrack(
  track: TargetableTrack,
  stageElement: HTMLElement,
): Promise<"restriction" | "crop" | null> {
  const scope: RecordingScope = window;
  if (isElementTargetFactory(scope.RestrictionTarget) && track.restrictTo) {
    try {
      await track.restrictTo(await scope.RestrictionTarget.fromElement(stageElement));
      return "restriction";
    } catch {
      // The stage may not qualify for Element Capture; Region Capture still crops it.
    }
  }
  if (isElementTargetFactory(scope.CropTarget) && track.cropTo) {
    try {
      await track.cropTo(await scope.CropTarget.fromElement(stageElement));
      return "crop";
    } catch {
      // Fall through to the canvas crop.
    }
  }
  return null;
}

/** Draws the stage's region of every tab frame onto a canvas and records that instead. */
async function cropOnCanvas(
  source: MediaStream,
  stageElement: HTMLElement,
): Promise<{ readonly stream: MediaStream; readonly dispose: () => void }> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = source;
  await video.play();
  const crop = () =>
    cropRectForElement(
      stageElement.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight },
      { width: video.videoWidth, height: video.videoHeight },
    );
  const first = crop();
  const canvas = document.createElement("canvas");
  canvas.width = first.outWidth;
  canvas.height = first.outHeight;
  const context = canvas.getContext("2d");
  if (context === null) {
    video.srcObject = null;
    throw new Error(m(msg("Canvas 2D is unavailable in this browser.")));
  }
  const framesFromVideo = "requestVideoFrameCallback" in video;
  let disposed = false;
  let frameRequest: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancelScheduled = () => {
    if (frameRequest !== null) video.cancelVideoFrameCallback(frameRequest);
    if (timer !== null) clearTimeout(timer);
    frameRequest = null;
    timer = null;
  };
  const draw = () => {
    cancelScheduled();
    if (disposed) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      const { sx, sy, sw, sh } = crop();
      context.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    }
    if (framesFromVideo) {
      frameRequest = video.requestVideoFrameCallback(draw);
      timer = setTimeout(draw, FRAME_WATCHDOG_MS);
    } else {
      timer = setTimeout(draw, FALLBACK_FRAME_MS);
    }
  };
  draw();
  const stream = canvas.captureStream(FRAME_RATE);
  return {
    stream,
    dispose: () => {
      disposed = true;
      cancelScheduled();
      stopStream(stream);
      video.pause();
      video.srcObject = null;
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

function tabCaptureOptions(): TabCaptureOptions {
  return {
    video: { displaySurface: "browser", frameRate: FRAME_RATE, cursor: "always" },
    audio: false,
    preferCurrentTab: true,
    selfBrowserSurface: "include",
    surfaceSwitching: "exclude",
    monitorTypeSurfaces: "exclude",
  };
}

/**
 * Asks to share this tab, narrows the capture to `stageElement` and starts recording it. The
 * recording ends on `stop()`, when the user stops sharing, or after ten minutes; `onStop` receives
 * the finished blob once in every case, after every track, timer and element is released.
 */
export async function startComparisonRecording(input: {
  readonly stageElement: HTMLElement;
  readonly onStop: (recorded: RecordedComparisonBlob) => void;
  readonly onWarning?: (warning: "time-limit") => void;
}): Promise<ComparisonRecordingStart> {
  const support = detectRecordingSupport();
  if (!support.supported) {
    return {
      ok: false,
      reason: "failed",
      message: m(msg("Screen recording is unavailable here.")),
    };
  }
  let source: MediaStream;
  try {
    source = await navigator.mediaDevices.getDisplayMedia(tabCaptureOptions());
  } catch (cause) {
    return {
      ok: false,
      reason: isCancelled(cause) ? "cancelled" : "failed",
      message: errorMessage(cause),
    };
  }
  const track: TargetableTrack | undefined = source.getVideoTracks()[0];
  if (track === undefined) {
    stopStream(source);
    return { ok: false, reason: "failed", message: m(msg("The shared tab has no video.")) };
  }

  const releases: Array<() => void> = [() => stopStream(source)];
  const release = () => {
    for (const dispose of releases.splice(0).reverse()) dispose();
  };
  let stream = source;
  let strategy: RecordingStrategy = "canvas";
  let recorder: MediaRecorder;
  const mimeType = pickRecordingMimeType();
  try {
    const targeted = await targetTrack(track, input.stageElement);
    if (targeted === null) {
      const canvas = await cropOnCanvas(source, input.stageElement);
      releases.push(canvas.dispose);
      stream = canvas.stream;
    } else {
      strategy = targeted;
    }
    recorder = new MediaRecorder(stream, {
      ...(mimeType === undefined ? {} : { mimeType }),
      videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
    });
  } catch (cause) {
    release();
    return { ok: false, reason: "failed", message: errorMessage(cause) };
  }

  const chunks: Blob[] = [];
  const startedAt = performance.now();
  const timers = [
    setTimeout(() => input.onWarning?.("time-limit"), WARN_AFTER_MS),
    setTimeout(() => void stop(), LIMIT_MS),
  ];
  let settle: (recorded: RecordedComparisonBlob) => void = () => {};
  const finished = new Promise<RecordedComparisonBlob>((resolve) => {
    settle = resolve;
  });
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    for (const timer of timers) clearTimeout(timer);
    track.removeEventListener("ended", onEnded);
    release();
    const type = recorder.mimeType || mimeType || "video/webm";
    const recorded: RecordedComparisonBlob = {
      blob: new Blob(chunks, { type }),
      mimeType: type,
      extension: type.startsWith("video/mp4") ? "mp4" : "webm",
      durationMs: Math.round(performance.now() - startedAt),
    };
    settle(recorded);
    input.onStop(recorded);
  };
  const stop = () => {
    if (recorder.state === "inactive") finish();
    else recorder.stop();
    return finished;
  };
  const onEnded = () => void stop();
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  recorder.addEventListener("stop", finish);
  recorder.addEventListener("error", () => void stop());
  track.addEventListener("ended", onEnded);
  try {
    recorder.start(TIMESLICE_MS);
  } catch (cause) {
    for (const timer of timers) clearTimeout(timer);
    track.removeEventListener("ended", onEnded);
    release();
    return { ok: false, reason: "failed", message: errorMessage(cause) };
  }
  return { ok: true, handle: { strategy, stop } };
}
