import type {
  AndroidPreviewEntry,
  AndroidPreviewModules,
  AndroidPreviewRenderResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CircleAlertIcon,
  CopyIcon,
  EllipsisIcon,
  FolderSearchIcon,
  MaximizeIcon,
  MinusIcon,
  PlayIcon,
  PlusIcon,
  PowerOffIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  SquareDashedIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { observeResize } from "~/lib/observeResize";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { AndroidIcon } from "../Icons";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { releaseAndroidRenderer } from "./androidPreviewApi";
import { auditComponentTree } from "./androidPreviewAudit";
import {
  type AndroidCompareRightSource,
  type AndroidPreviewViewMode,
  useAndroidPreviewStore,
} from "./androidPreviewStore";
import {
  AndroidRecordButton,
  AndroidRecordingResult,
  useComparisonRecorder,
} from "./AndroidCompareRecorder";
import {
  AndroidCompareStage,
  type AndroidH5Target,
  AndroidOverlayControls,
  androidFitZoom,
  androidH5Sandbox,
  H5_VIEWPORT,
} from "./AndroidCompareStage";
import { AndroidDevicePicker, AndroidDeviceSource } from "./AndroidDeviceSource";
import { AndroidDebugBackgrounds } from "./AndroidDebugBackgrounds";
import { AndroidH5SourcePicker } from "./AndroidH5SourcePicker";
import { AndroidInspector } from "./AndroidInspector";
import { androidPreviewLabel, AndroidPreviewPicker } from "./AndroidPreviewPicker";
import { AndroidRenderCanvas } from "./AndroidRenderCanvas";
import { androidRenderDebugPrompt, AndroidRenderErrorCard } from "./AndroidRenderErrorCard";
import {
  type AndroidLoad,
  useAndroidArtifactImage,
  useAndroidComponentTree,
  useAndroidHandoff,
  useAndroidModules,
  useAndroidPreviewList,
  useAndroidRender,
  useElapsedSeconds,
} from "./useAndroidPreviewData";

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, 3, 4];
const FALLBACK_DENSITY_DPI = 160;

type RenderEntry = AndroidPreviewRenderResult["results"][number];

/** The render result for `selected`: by preview id, else by its place among same-method previews. */
function resultFor(
  result: AndroidPreviewRenderResult,
  selected: AndroidPreviewEntry,
  previews: readonly AndroidPreviewEntry[],
): RenderEntry | null {
  const byId = result.results.find((entry) => entry.previewId === selected.id);
  if (byId) return byId;
  const siblings = previews.filter((entry) => entry.methodFqn === selected.methodFqn);
  const matching = result.results.filter((entry) => entry.methodFqn === selected.methodFqn);
  return matching[Math.max(0, siblings.indexOf(selected))] ?? matching[0] ?? null;
}

function missingTools(modules: AndroidPreviewModules): string[] {
  const { toolchain } = modules;
  return [
    ...(toolchain.android ? [] : ["android CLI"]),
    ...(toolchain.jdk ? [] : ["JDK"]),
    ...(toolchain.sdk ? [] : ["Android SDK"]),
  ];
}

function CenteredState(props: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly busy?: boolean;
}) {
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 overflow-y-auto">
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            {props.busy ? <Spinner size="md" tone="muted" /> : <AndroidIcon />}
          </EmptyMedia>
          <EmptyTitle>{props.title}</EmptyTitle>
          {props.description ? <EmptyDescription>{props.description}</EmptyDescription> : null}
        </EmptyHeader>
        {props.action ?? null}
      </Empty>
    </div>
  );
}

function JobStatus(props: {
  readonly label: ReactNode;
  readonly startedAt: number | null;
  readonly coldStart: boolean;
  readonly onCancel: (() => void) | null;
}) {
  const seconds = useElapsedSeconds(props.startedAt);
  return (
    <div className="flex flex-col gap-1 border-b bg-muted/40 px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <Spinner size="sm" tone="muted" />
        <span className="min-w-0 flex-1 truncate text-foreground">{props.label}</span>
        <span className="font-mono text-muted-foreground tabular-nums">{seconds}s</span>
        {props.onCancel ? (
          <Button variant="ghost" size="micro" onClick={props.onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
      {props.coldStart && seconds >= 8 ? (
        <p className="text-muted-foreground">
          <T>
            The first render downloads the Compose renderer (about 279 MB) and starts a Gradle
            daemon. Later renders take seconds.
          </T>
        </p>
      ) : null}
    </div>
  );
}

function IconAction(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      label={props.label}
      render={
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={props.label}
          disabled={props.disabled}
          onClick={props.onClick}
        />
      }
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}

const loadErrorTitle = (load: AndroidLoad<unknown>) =>
  load.status === "cancelled" ? msg("The scan was cancelled.") : msg("Couldn't list previews.");

/**
 * Renders Jetpack Compose `@Preview` functions from the thread's workspace on its environment,
 * audits them against M3's 4dp grid and 48dp touch targets, and compares them with an H5 page.
 */
export function AndroidPreviewPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { threadRef } = props;
  const { environmentId, threadId } = threadRef;
  const workspaceKey = `${environmentId}|${props.workspaceRoot ?? threadId}`;

  const modules = useAndroidModules(environmentId, threadId);
  const savedModule = useAndroidPreviewStore((store) => store.moduleByWorkspace[workspaceKey]);
  const ready = modules.load.status === "ready" ? modules.load.value : null;
  const module =
    ready === null || !ready.isAndroid
      ? null
      : ready.modules.some((entry) => entry.id === savedModule)
        ? (savedModule ?? null)
        : (ready.defaultModule ?? ready.modules[0]?.id ?? null);
  const cliReady = ready?.toolchain.android === true;

  const list = useAndroidPreviewList(environmentId, threadId, cliReady ? module : null);
  const listed = list.load.status === "ready" ? list.load.value : null;
  const previews = listed?.previews ?? [];
  const moduleKey = `${workspaceKey}|${module}`;
  const savedPreview = useAndroidPreviewStore((store) => store.previewByModule[moduleKey]);
  const selected =
    previews.find((entry) => entry.id === savedPreview) ??
    previews.find((entry) => entry.changed) ??
    null;

  const render = useAndroidRender({
    environmentId,
    threadId,
    module,
    methodFqn: selected?.methodFqn ?? null,
    renderKey: `${moduleKey}|${selected?.id}`,
  });
  const renderResult = render.load.status === "ready" ? render.load.value : null;
  const entry = renderResult && selected ? resultFor(renderResult, selected, previews) : null;
  const image = useAndroidArtifactImage(environmentId, entry?.imageUrl);
  const treeLoad = useAndroidComponentTree(environmentId, entry?.componentTreeUrl);
  const tree = treeLoad?.status === "ready" ? treeLoad.value : null;
  const issues = tree === null ? [] : auditComponentTree(tree);

  const viewMode = useAndroidPreviewStore((store) => store.viewMode);
  const overlayOpacity = useAndroidPreviewStore((store) => store.overlayOpacity);
  const h5Source = useAndroidPreviewStore((store) => store.h5SourceByWorkspace[workspaceKey]);
  const rightSource = useAndroidPreviewStore(
    (store) => store.rightSourceByWorkspace[workspaceKey] ?? "compose",
  );
  // The panel mounts only while it is the active tab, so an open panel means it is on screen.
  const panelVisible = useRightPanelStore(
    (store) => selectThreadRightPanelState(store.byThreadKey, threadRef).isOpen,
  );
  const sideBySide = viewMode === "side-by-side";
  const deviceOnRight = sideBySide && rightSource === "device";
  const recorder = useComparisonRecorder({
    environmentId,
    active: panelVisible && sideBySide,
    label: selected ? androidPreviewLabel(selected) : (module ?? ""),
  });
  const recording = recorder.phase.status !== "idle";
  const stageRef = useRef<HTMLDivElement>(null);
  const handoff = useAndroidHandoff(environmentId, viewMode !== "compose");
  const [zoomChoice, setZoomChoice] = useState<number | "fit">("fit");
  const [inspect, setInspect] = useState(true);
  const [audit, setAudit] = useState(true);
  const [selection, setSelection] = useState<{ renderId: string; nodeId: string } | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [overlay, setOverlay] = useState({ swapped: false, interactive: false });

  const densityDpi = entry?.densityDpi ?? tree?.densityDpi ?? FALLBACK_DENSITY_DPI;
  const composeSize =
    entry?.width !== undefined && entry.height !== undefined
      ? { widthDp: (entry.width * 160) / densityDpi, heightDp: (entry.height * 160) / densityDpi }
      : null;
  const fitZoom =
    stage.width > 0
      ? androidFitZoom(
          viewMode,
          stage,
          deviceOnRight ? H5_VIEWPORT : (composeSize ?? H5_VIEWPORT),
          deviceOnRight,
        )
      : 1;
  const zoom = zoomChoice === "fit" ? fitZoom : zoomChoice;
  const selectedNodeId =
    selection !== null && selection.renderId === renderResult?.renderId ? selection.nodeId : null;
  const selectNode = (nodeId: string | null) =>
    setSelection(
      nodeId === null || renderResult === null ? null : { renderId: renderResult.renderId, nodeId },
    );

  const handoffReady = handoff.load.status === "ready" ? handoff.load.value : null;
  const demo =
    h5Source?.kind === "demo"
      ? handoffReady?.handoff.demos.find((candidate) => candidate.id === h5Source.id)
      : undefined;
  const h5Target: AndroidH5Target | null =
    h5Source?.kind === "url"
      ? {
          src: h5Source.url,
          title: new URL(h5Source.url).host || h5Source.url,
          sandbox: androidH5Sandbox(h5Source, handoffReady?.origin ?? null),
        }
      : demo && handoffReady
        ? {
            src: new URL(demo.url, handoffReady.origin).toString(),
            title: demo.title,
            sandbox: androidH5Sandbox({ kind: "demo" }, handoffReady.origin),
          }
        : null;

  const openSource = (relativePath: string, line: number | undefined) =>
    useRightPanelStore.getState().openFile(threadRef, relativePath, line, "preview");
  const debugPrompt = (failed: RenderEntry) =>
    androidRenderDebugPrompt({
      module: renderResult?.module ?? module ?? "",
      entry: failed,
      sourcePath: selected?.sourcePath,
      sourceLine: selected?.sourceLine,
    });
  const appendToComposer = (prompt: string) => {
    const store = useComposerDraftStore.getState();
    const current = store.getComposerDraft(props.composerDraftTarget)?.prompt ?? "";
    store.setPrompt(
      props.composerDraftTarget,
      current.trim() ? `${current.trimEnd()}\n\n${prompt}` : prompt,
    );
    toastManager.add({ type: "success", title: m(msg("Added to the composer")) });
  };
  const compareWithH5Url = (url: string) => {
    const store = useAndroidPreviewStore.getState();
    store.setH5Source(workspaceKey, { kind: "url", url });
    if (store.viewMode === "compose") store.setViewMode("side-by-side");
  };
  const copy = (text: string) =>
    void writeTextToClipboard(text).then(
      () => toastManager.add({ type: "success", title: m(msg("Copied to clipboard")) }),
      () => toastManager.add({ type: "error", title: m(msg("Couldn't copy to the clipboard")) }),
    );
  const release = () =>
    void releaseAndroidRenderer(environmentId).then((result) =>
      toastManager.add(
        result.ok
          ? {
              type: "success",
              title: result.value.released
                ? m(msg("Render daemon released"))
                : m(msg("No render daemon was running")),
            }
          : {
              type: "error",
              title: m(msg("Couldn't release the render daemon")),
              description: result.message,
            },
      ),
    );
  const zoomBy = (direction: 1 | -1) => {
    const next =
      direction === 1
        ? ZOOM_STEPS.find((step) => step > zoom + 0.001)
        : ZOOM_STEPS.findLast((step) => step < zoom - 0.001);
    if (next !== undefined) setZoomChoice(next);
  };
  // The capture follows the stage, so its size stays put while recording.
  const startRecording = () => {
    if (zoomChoice === "fit") setZoomChoice(zoom);
    recorder.start(stageRef.current);
  };
  const observeStage = (element: HTMLDivElement) =>
    observeResize(element, ([observed]) => {
      if (!observed) return;
      const width = Math.round(observed.contentRect.width);
      const height = Math.round(observed.contentRect.height);
      setStage((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    });

  const header = (
    <header className="flex flex-wrap items-center gap-1.5 border-b px-2 py-1.5">
      {ready?.isAndroid && ready.modules.length > 0 ? (
        <Select
          value={module}
          onValueChange={(value) => {
            if (typeof value === "string")
              useAndroidPreviewStore.getState().setModule(workspaceKey, value);
          }}
        >
          <SelectTrigger
            size="xs"
            className="w-auto min-w-0 max-w-44"
            aria-label={gt`Gradle module`}
          >
            <SelectValue>{module}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {ready.modules.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id}>
                <span className="font-mono">{candidate.id}</span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {listed ? (
        <AndroidPreviewPicker
          previews={previews}
          selected={selected}
          onSelect={(next) => useAndroidPreviewStore.getState().setPreview(moduleKey, next.id)}
        />
      ) : (
        <span className="min-w-0 flex-1" />
      )}
      <div className="flex items-center gap-0.5">
        {module !== null ? (
          <AndroidDebugBackgrounds
            environmentId={environmentId}
            threadId={threadId}
            module={module}
            h5Url={h5Source?.kind === "url" ? h5Source.url : null}
            activeDemo={
              h5Source?.kind === "demo"
                ? { id: h5Source.id, title: demo?.title ?? h5Source.id }
                : null
            }
            target={
              selected
                ? {
                    methodFqn: selected.methodFqn,
                    sourcePath: selected.sourcePath,
                    sourceLine: selected.sourceLine,
                  }
                : null
            }
            onUseAsH5Url={compareWithH5Url}
            onAppendToComposer={appendToComposer}
            onCopy={copy}
          />
        ) : null}
        <IconAction
          label={gt`Render again`}
          disabled={selected === null || render.load.status === "job"}
          onClick={render.rerender}
        >
          <PlayIcon />
        </IconAction>
        <IconAction
          label={gt`Rescan previews`}
          disabled={!cliReady || module === null || list.load.status === "job"}
          onClick={() => list.refresh(true)}
        >
          <RefreshCwIcon />
        </IconAction>
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-xs" aria-label={gt`More actions`} />}
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={modules.reload}>
              <FolderSearchIcon />
              <T>Rescan modules</T>
            </MenuItem>
            <MenuItem
              disabled={selected === null}
              onClick={() => selected && copy(selected.methodFqn)}
            >
              <CopyIcon />
              <T>Copy FQN</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem disabled={!cliReady} onClick={release}>
              <PowerOffIcon />
              <T>Release render daemon</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </header>
  );

  if (modules.load.status !== "ready") {
    return (
      <div className="@container/android-preview flex min-h-0 flex-1 flex-col">
        {modules.load.status === "error" ? (
          <CenteredState
            title={<T>Couldn't check this workspace</T>}
            description={modules.load.message}
            action={
              <Button variant="outline" size="sm" onClick={modules.reload}>
                <T>Try again</T>
              </Button>
            }
          />
        ) : (
          <CenteredState busy title={<T>Looking for Android modules</T>} />
        )}
      </div>
    );
  }
  const scanned = modules.load.value;
  if (!scanned.isAndroid || module === null) {
    return (
      <div className="@container/android-preview flex min-h-0 flex-1 flex-col">
        <CenteredState
          title={<T>No Android module here</T>}
          description={
            scanned.isGradle ? (
              <T>This Gradle build has no Android application or library module.</T>
            ) : (
              <T>Compose Preview needs a Gradle project with an Android module.</T>
            )
          }
          action={
            <Button variant="outline" size="sm" onClick={modules.reload}>
              <T>Scan again</T>
            </Button>
          }
        />
      </div>
    );
  }
  const missing = missingTools(scanned);
  const listJob = list.load.status === "job" ? list.load : null;
  const renderJob = render.load.status === "job" ? render.load : null;

  let body: ReactNode;
  if (!cliReady) {
    body = (
      <CenteredState
        title={<T>Install the android CLI</T>}
        description={
          <T>
            Compose Preview renders with the <Var>android</Var> command-line tool on the machine
            running this environment. Install it, then scan again.
          </T>
        }
        action={
          <Button variant="outline" size="sm" onClick={modules.reload}>
            <T>Scan again</T>
          </Button>
        }
      />
    );
  } else if (list.load.status === "error" || list.load.status === "cancelled") {
    body = (
      <CenteredState
        title={messages(loadErrorTitle(list.load))}
        description={list.load.status === "error" ? list.load.message : undefined}
        action={
          <Button variant="outline" size="sm" onClick={() => list.refresh(false)}>
            <T>Try again</T>
          </Button>
        }
      />
    );
  } else if (listed === null) {
    body = <CenteredState busy title={<T>Finding @Preview functions</T>} />;
  } else if (previews.length === 0) {
    body = (
      <CenteredState
        title={<T>No @Preview functions</T>}
        description={
          <T>
            Nothing in <Var>{module}</Var> is annotated with <Var>@Preview</Var>.
          </T>
        }
      />
    );
  } else if (selected === null) {
    body = (
      <CenteredState
        title={<T>Choose a preview</T>}
        description={<T>Pick a @Preview above to render it on this environment.</T>}
      />
    );
  } else {
    const failed = entry !== null && entry.status !== "ok" ? entry : null;
    const canvas =
      entry !== null && entry.status !== "error" && entry.width && entry.height && image ? (
        <AndroidRenderCanvas
          image={
            image.status === "ready"
              ? { status: "ready", url: image.value }
              : image.status === "error"
                ? { status: "error", message: image.message }
                : { status: "loading" }
          }
          widthPx={entry.width}
          heightPx={entry.height}
          densityDpi={densityDpi}
          zoom={zoom}
          tree={tree}
          issues={issues}
          inspect={inspect}
          audit={audit}
          selectedId={selectedNodeId}
          onSelect={selectNode}
        />
      ) : null;
    body = (
      <>
        <div className="flex flex-wrap items-center gap-1.5 border-b px-2 py-1">
          <ToggleGroup
            value={[viewMode]}
            onValueChange={(value) => {
              const next = value[0] as AndroidPreviewViewMode | undefined;
              if (next) useAndroidPreviewStore.getState().setViewMode(next);
            }}
            aria-label={gt`View mode`}
            disabled={recording}
          >
            <ToggleGroupItem value="compose">
              <T>Compose</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="side-by-side">
              <T>Side by side</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="overlay">
              <T>Overlay</T>
            </ToggleGroupItem>
          </ToggleGroup>
          <Toggle
            size="xs"
            variant="outline"
            pressed={inspect}
            onPressedChange={setInspect}
            disabled={tree === null || deviceOnRight}
            aria-label={gt`Inspect`}
          >
            <ScanSearchIcon />
            <span className="@max-[440px]/android-preview:sr-only">
              <T>Inspect</T>
            </span>
          </Toggle>
          <Toggle
            size="xs"
            variant="outline"
            pressed={audit}
            onPressedChange={setAudit}
            disabled={tree === null || deviceOnRight}
            aria-label={gt`Audit`}
          >
            <SquareDashedIcon />
            <span className="@max-[440px]/android-preview:sr-only">
              <T>Audit</T>
            </span>
          </Toggle>
          <div className="ms-auto flex items-center gap-0.5">
            <IconAction
              label={gt`Zoom out`}
              disabled={recording || zoom <= ZOOM_STEPS[0]!}
              onClick={() => zoomBy(-1)}
            >
              <MinusIcon />
            </IconAction>
            <span className="w-10 text-center font-mono text-muted-foreground text-xs tabular-nums">
              {Math.round(zoom * 100)}%
            </span>
            <IconAction
              label={gt`Zoom in`}
              disabled={recording || zoom >= ZOOM_STEPS.at(-1)!}
              onClick={() => zoomBy(1)}
            >
              <PlusIcon />
            </IconAction>
            <Toggle
              size="xs"
              pressed={zoomChoice === "fit"}
              onPressedChange={(pressed) => setZoomChoice(pressed ? "fit" : 1)}
              disabled={recording}
              aria-label={gt`Fit to window`}
            >
              <MaximizeIcon />
            </Toggle>
          </div>
          {viewMode === "compose" ? null : (
            <div className="flex w-full flex-wrap items-center gap-1.5">
              <AndroidH5SourcePicker
                source={h5Source ?? null}
                title={h5Target?.title ?? null}
                handoff={handoff.load}
                onReloadHandoff={handoff.reload}
                onChange={(source) =>
                  useAndroidPreviewStore.getState().setH5Source(workspaceKey, source)
                }
              />
              {viewMode === "overlay" ? (
                <AndroidOverlayControls
                  settings={{ opacity: overlayOpacity, ...overlay }}
                  onOpacityChange={(opacity) =>
                    useAndroidPreviewStore.getState().setOverlayOpacity(opacity)
                  }
                  onSwappedChange={(swapped) => setOverlay((current) => ({ ...current, swapped }))}
                  onInteractiveChange={(interactive) =>
                    setOverlay((current) => ({ ...current, interactive }))
                  }
                />
              ) : null}
              {sideBySide ? (
                <>
                  <ToggleGroup
                    value={[rightSource]}
                    onValueChange={(value) => {
                      const next = value[0] as AndroidCompareRightSource | undefined;
                      if (next)
                        useAndroidPreviewStore.getState().setRightSource(workspaceKey, next);
                    }}
                    disabled={recording}
                    aria-label={gt`Compare H5 with`}
                  >
                    <ToggleGroupItem value="compose">
                      <T>Compose @Preview</T>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="device">
                      <T>Android device</T>
                    </ToggleGroupItem>
                  </ToggleGroup>
                  {deviceOnRight ? (
                    <AndroidDevicePicker
                      environmentId={environmentId}
                      workspaceKey={workspaceKey}
                      disabled={recording}
                    />
                  ) : null}
                  <div className="ms-auto">
                    <AndroidRecordButton recorder={recorder} onStart={startRecording} />
                  </div>
                </>
              ) : null}
            </div>
          )}
        </div>
        {recorder.outcome ? (
          <div className="m-2 mb-0">
            <AndroidRecordingResult environmentId={environmentId} recorder={recorder} />
          </div>
        ) : null}
        {renderJob || render.load.status === "loading" ? (
          <JobStatus
            label={
              <T>
                Rendering <Var>{androidPreviewLabel(selected)}</Var>
              </T>
            }
            startedAt={renderJob?.startedAt ?? null}
            coldStart
            onCancel={renderJob ? render.cancel : null}
          />
        ) : null}
        {missing.length > 0 ? (
          <Alert variant="warning" size="compact" className="m-2 mb-0">
            <CircleAlertIcon />
            <AlertTitle>
              <T>
                Missing on this environment: <Var>{missing.join(", ")}</Var>
              </T>
            </AlertTitle>
          </Alert>
        ) : null}
        {render.load.status === "error" || render.load.status === "cancelled" ? (
          <Alert
            variant={render.load.status === "error" ? "error" : "default"}
            size="compact"
            className="m-2 mb-0"
          >
            <AlertTitle>
              {render.load.status === "error" ? <T>Render failed</T> : <T>Render cancelled</T>}
            </AlertTitle>
            {render.load.status === "error" ? (
              <AlertDescription>{render.load.message}</AlertDescription>
            ) : null}
            <AlertDescription>
              <div>
                <Button variant="outline" size="xs" onClick={render.rerender}>
                  <T>Render again</T>
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : null}
        {failed ? (
          <div className="m-2 mb-0">
            <AndroidRenderErrorCard
              entry={failed}
              onSendToThread={() => appendToComposer(debugPrompt(failed))}
              onCopy={() => copy(debugPrompt(failed))}
              onOpenSource={
                selected.sourcePath
                  ? () => openSource(selected.sourcePath!, selected.sourceLine)
                  : null
              }
            />
          </div>
        ) : null}
        <div
          ref={observeStage}
          className="scrollbar-gutter-both flex min-h-0 flex-1 overflow-auto bg-muted/30"
        >
          <div className="m-auto p-4">
            {canvas || viewMode !== "compose" ? (
              <AndroidCompareStage
                mode={viewMode}
                zoom={zoom}
                compose={canvas}
                composeSize={composeSize}
                h5={h5Target}
                h5Placeholder={
                  <div className="flex size-full items-center justify-center bg-muted p-4 text-center text-muted-foreground text-xs">
                    <T>Choose an H5 page to compare.</T>
                  </div>
                }
                overlay={{ opacity: overlayOpacity, ...overlay }}
                rightSource={rightSource}
                stageRef={stageRef}
                recordingStartedAt={
                  recorder.phase.status === "recording" ? recorder.phase.startedAt : null
                }
                rightPane={
                  deviceOnRight ? (
                    <AndroidDeviceSource
                      threadRef={threadRef}
                      workspaceKey={workspaceKey}
                      zoom={zoom}
                      visible={panelVisible && deviceOnRight}
                    />
                  ) : undefined
                }
              />
            ) : null}
          </div>
        </div>
        {!deviceOnRight && tree !== null && renderResult !== null ? (
          <AndroidInspector
            key={renderResult.renderId}
            tree={tree}
            issues={issues}
            selectedId={selectedNodeId}
            onSelect={selectNode}
            sourceFileMap={renderResult.sourceFileMap}
            onOpenSource={openSource}
          />
        ) : null}
      </>
    );
  }

  return (
    <div className="@container/android-preview flex min-h-0 flex-1 flex-col bg-background">
      {header}
      {listJob ? (
        <JobStatus
          label={
            <T>
              Scanning <Var>{module}</Var> for previews
            </T>
          }
          startedAt={listJob.startedAt}
          coldStart={false}
          onCancel={list.cancel}
        />
      ) : null}
      {body}
    </div>
  );
}
