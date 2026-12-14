import { T, useGT, Var } from "gt-react";
import { ArrowLeftRightIcon, MousePointerClickIcon } from "lucide-react";
import { type ReactNode, type Ref, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Toggle } from "../ui/toggle";
import { formatRecordingClock, roundEvenDimension } from "./androidCompareRecording";
import type { AndroidCompareRightSource, AndroidPreviewViewMode } from "./androidPreviewStore";
import { useElapsedSeconds } from "./useAndroidPreviewData";

/** The H5 reference phone the design handoff targets, in CSS px (= dp). */
export const H5_VIEWPORT = { widthDp: 390, heightDp: 844 } as const;
const PHONE_BEZEL_PX = 8;
const PHONE_CHIN_PX = 20;
const STAGE_GAP_PX = 24;
const STAGE_PADDING_PX = 32;
// The recorded side-by-side card: border, inset, comparison header and the phones' captions.
const COMPARE_BORDER_PX = 1;
const COMPARE_INSET_PX = 12;
const COMPARE_HEADER_PX = 32;
const COMPARE_CAPTION_PX = 28;

export interface AndroidH5Target {
  readonly src: string;
  readonly title: string;
  readonly sandbox: string;
}

export interface AndroidOverlaySettings {
  readonly opacity: number;
  readonly swapped: boolean;
  readonly interactive: boolean;
}

interface DpSize {
  readonly widthDp: number;
  readonly heightDp: number;
}

const HANDOFF_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals";

/**
 * Server-served demos never get `allow-same-origin`: they would run as the environment's origin.
 * A custom page keeps its own origin only when that is neither the app's nor the environment's,
 * so it is denied until the environment's origin is known.
 */
export function androidH5Sandbox(
  source: { readonly kind: "demo" } | { readonly kind: "url"; readonly url: string },
  environmentOrigin: string | null,
): string {
  if (source.kind === "demo" || environmentOrigin === null) return HANDOFF_SANDBOX;
  const origin = new URL(source.url).origin;
  const sharesOrigin = origin === window.location.origin || origin === environmentOrigin;
  return sharesOrigin ? HANDOFF_SANDBOX : `${HANDOFF_SANDBOX} allow-same-origin`;
}

/**
 * The zoom that fits the stage's content in `available`, between 25% and 400%. `rightFramed` says
 * the side-by-side right pane sits in a phone frame too, like a live device.
 */
export function androidFitZoom(
  mode: AndroidPreviewViewMode,
  available: { readonly width: number; readonly height: number },
  compose: DpSize,
  rightFramed = false,
): number {
  const width = Math.max(1, available.width - STAGE_PADDING_PX);
  const height = Math.max(1, available.height - STAGE_PADDING_PX);
  const frame = (size: DpSize, zoom: number) => ({
    width: size.widthDp * zoom + PHONE_BEZEL_PX * 2,
    height: size.heightDp * zoom + PHONE_BEZEL_PX + PHONE_CHIN_PX,
  });
  let zoom: number;
  if (mode === "side-by-side") {
    const chrome = frame(H5_VIEWPORT, 0);
    const card = (COMPARE_BORDER_PX + COMPARE_INSET_PX) * 2;
    zoom = Math.min(
      (width - card - chrome.width * (rightFramed ? 2 : 1) - STAGE_GAP_PX) /
        (H5_VIEWPORT.widthDp + compose.widthDp),
      (height - card - COMPARE_HEADER_PX - COMPARE_CAPTION_PX - chrome.height) /
        Math.max(H5_VIEWPORT.heightDp, compose.heightDp),
    );
  } else {
    zoom = Math.min(width / compose.widthDp, height / compose.heightDp);
  }
  return Math.min(4, Math.max(0.25, zoom));
}

/** A plain phone body: the whole screen and the chin below it stay visible at every zoom. */
export function AndroidPhoneFrame(props: {
  readonly size: DpSize;
  readonly zoom: number;
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <figure className="flex shrink-0 flex-col items-center gap-2">
      <div
        className="flex flex-col items-center rounded-3xl bg-black shadow-md ring-1 ring-black/30 dark:ring-white/12"
        style={{ padding: `${PHONE_BEZEL_PX}px ${PHONE_BEZEL_PX}px 0` }}
      >
        <div
          className="relative overflow-hidden rounded-2xl bg-white"
          style={{
            width: props.size.widthDp * props.zoom,
            height: props.size.heightDp * props.zoom,
          }}
        >
          {props.children}
        </div>
        <div className="flex items-center justify-center" style={{ height: PHONE_CHIN_PX }}>
          <div aria-hidden className="h-1 w-14 rounded-full bg-white/28" />
        </div>
      </div>
      <figcaption className="flex max-w-full flex-wrap items-center justify-center gap-1.5 text-muted-foreground text-xs">
        {props.label}
      </figcaption>
    </figure>
  );
}

/** The H5 page at its own viewport, scaled to the shared dp zoom. */
function AndroidH5Frame(props: {
  readonly target: AndroidH5Target;
  readonly size: DpSize;
  readonly zoom: number;
  readonly interactive: boolean;
}) {
  return (
    <iframe
      key={props.target.src}
      src={props.target.src}
      title={props.target.title}
      sandbox={props.target.sandbox}
      referrerPolicy="no-referrer"
      allow=""
      className={cn(
        "absolute top-0 left-0 origin-top-left border-0 bg-white",
        !props.interactive && "pointer-events-none",
      )}
      style={{
        width: props.size.widthDp,
        height: props.size.heightDp,
        transform: `scale(${props.zoom})`,
      }}
    />
  );
}

export function AndroidOverlayControls(props: {
  readonly settings: AndroidOverlaySettings;
  readonly onOpacityChange: (opacity: number) => void;
  readonly onSwappedChange: (swapped: boolean) => void;
  readonly onInteractiveChange: (interactive: boolean) => void;
}) {
  const gt = useGT();
  const { settings } = props;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <label className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <T>H5 opacity</T>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={settings.opacity}
          aria-label={gt`H5 overlay opacity`}
          onChange={(event) => props.onOpacityChange(Number(event.currentTarget.value))}
          className="w-24 accent-primary"
        />
        <span className="w-9 text-right font-mono text-foreground tabular-nums">
          {settings.opacity}%
        </span>
      </label>
      <Toggle
        size="xs"
        variant="outline"
        pressed={settings.swapped}
        onPressedChange={props.onSwappedChange}
        aria-label={gt`Swap layers`}
      >
        <ArrowLeftRightIcon />
        <span className="@max-[440px]/android-preview:sr-only">
          <T>Swap layers</T>
        </span>
      </Toggle>
      <Toggle
        size="xs"
        variant="outline"
        pressed={settings.interactive}
        onPressedChange={props.onInteractiveChange}
        aria-label={gt`Interact with H5`}
      >
        <MousePointerClickIcon />
        <span className="@max-[440px]/android-preview:sr-only">
          <T>Interact with H5</T>
        </span>
      </Toggle>
    </div>
  );
}

/** Names both sides inside the recorded card, with the elapsed time while recording. */
function AndroidCompareHeader(props: {
  readonly rightSource: AndroidCompareRightSource;
  readonly recordingStartedAt: number | null;
}) {
  const seconds = useElapsedSeconds(props.recordingStartedAt);
  const recording = props.recordingStartedAt !== null;
  const variant = recording ? "secondary" : "outline";
  return (
    <div className="mb-2 flex h-6 items-center justify-between gap-2">
      <Badge variant={variant} size="lg">
        <T>H5</T>
      </Badge>
      {recording ? (
        <span className="flex items-center gap-1.5 font-medium font-mono text-foreground text-xs tabular-nums">
          <span aria-hidden className="size-2 rounded-full bg-destructive" />
          {formatRecordingClock(seconds)}
        </span>
      ) : null}
      <Badge variant={variant} size="lg">
        {props.rightSource === "device" ? <T>Android</T> : <T>Compose</T>}
      </Badge>
    </div>
  );
}

/**
 * The card a comparison recording captures. It isolates its own stacking context for Element
 * Capture and keeps even pixel dimensions for H.264, with room for every full phone frame.
 */
function AndroidSideBySideCard({
  stageRef,
  header,
  children,
}: {
  readonly stageRef: Ref<HTMLDivElement> | undefined;
  readonly header: ReactNode;
  readonly children: ReactNode;
}) {
  const [content, setContent] = useState({ width: 0, height: 0 });
  const measure = (element: HTMLDivElement) =>
    observeResize(element, ([observed]) => {
      if (!observed) return;
      const { width, height } = observed.contentRect;
      setContent((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    });
  const edge = (COMPARE_BORDER_PX + COMPARE_INSET_PX) * 2;
  return (
    <div
      ref={stageRef}
      className="isolate rounded-lg border bg-background p-3"
      style={
        content.width > 0
          ? {
              width: roundEvenDimension(Math.ceil(content.width + edge)),
              height: roundEvenDimension(Math.ceil(content.height + edge)),
            }
          : undefined
      }
    >
      <div ref={measure} className="flex w-max flex-col">
        {header}
        <div className="flex items-start justify-center" style={{ gap: STAGE_GAP_PX }}>
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * Lays out Compose next to or over the H5 reference. `rightPane` replaces the Compose pane in
 * side-by-side mode, so another live surface can sit opposite the H5 page.
 */
export function AndroidCompareStage(props: {
  readonly mode: AndroidPreviewViewMode;
  readonly zoom: number;
  readonly compose: ReactNode;
  readonly composeSize: DpSize | null;
  readonly h5: AndroidH5Target | null;
  readonly h5Placeholder: ReactNode;
  readonly overlay: AndroidOverlaySettings;
  readonly rightPane?: ReactNode;
  readonly rightSource?: AndroidCompareRightSource;
  readonly stageRef?: Ref<HTMLDivElement>;
  readonly recordingStartedAt?: number | null;
}) {
  const { mode, zoom, composeSize, h5 } = props;
  if (mode === "compose") return <>{props.compose}</>;
  if (mode === "side-by-side") {
    const widthDp = composeSize === null ? null : Math.round(composeSize.widthDp);
    return (
      <AndroidSideBySideCard
        stageRef={props.stageRef}
        header={
          <AndroidCompareHeader
            rightSource={props.rightSource ?? "compose"}
            recordingStartedAt={props.recordingStartedAt ?? null}
          />
        }
      >
        <AndroidPhoneFrame
          size={H5_VIEWPORT}
          zoom={zoom}
          label={
            <T>
              H5 · <Var>{H5_VIEWPORT.widthDp}</Var>dp
            </T>
          }
        >
          {h5 ? (
            <AndroidH5Frame target={h5} size={H5_VIEWPORT} zoom={zoom} interactive />
          ) : (
            props.h5Placeholder
          )}
        </AndroidPhoneFrame>
        {props.rightPane ?? (
          <figure className="flex shrink-0 flex-col items-center gap-2">
            {props.compose}
            <figcaption className="flex flex-wrap items-center justify-center gap-1.5 text-muted-foreground text-xs">
              {widthDp === null ? (
                <T>Compose</T>
              ) : (
                <T>
                  Compose · <Var>{widthDp}</Var>dp
                </T>
              )}
              {widthDp !== null && widthDp !== H5_VIEWPORT.widthDp ? (
                <Badge variant="warning" size="sm">
                  <T>
                    Width differs from H5 by <Var>{widthDp - H5_VIEWPORT.widthDp}</Var>dp
                  </T>
                </Badge>
              ) : null}
            </figcaption>
          </figure>
        )}
      </AndroidSideBySideCard>
    );
  }
  const size = composeSize ?? H5_VIEWPORT;
  const { opacity, swapped, interactive } = props.overlay;
  const top = opacity / 100;
  return (
    <div
      className="relative shrink-0 overflow-hidden"
      style={{ width: size.widthDp * zoom, height: size.heightDp * zoom }}
    >
      <div
        className={cn("absolute inset-0", swapped && interactive && "pointer-events-none")}
        style={swapped ? { opacity: top, zIndex: 1 } : undefined}
      >
        {props.compose}
      </div>
      {h5 ? (
        <div className="absolute inset-0" style={swapped ? undefined : { opacity: top, zIndex: 1 }}>
          <AndroidH5Frame
            target={h5}
            size={size}
            zoom={zoom}
            interactive={swapped || interactive}
          />
        </div>
      ) : (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-2">
          <Badge variant="outline">
            <T>Choose an H5 page to compare.</T>
          </Badge>
        </div>
      )}
    </div>
  );
}
