import { useAtomValue } from "@effect/atom-react";
import {
  type AndroidPreviewRecording,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CircleIcon,
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  SquareIcon,
  VideoIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { formatBytes } from "~/lib/formatBytes";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "../preview/fileExplorerLabel";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  type ComparisonRecordingHandle,
  detectRecordingSupport,
  downloadRecording,
  formatRecordingClock,
  type RecordedComparisonBlob,
  recordingFileStem,
  startComparisonRecording,
} from "./androidCompareRecording";
import { uploadAndroidRecording } from "./androidPreviewApi";
import { useElapsedSeconds } from "./useAndroidPreviewData";

type RecorderPhase =
  | { readonly status: "idle" }
  | { readonly status: "starting" }
  | { readonly status: "recording"; readonly startedAt: number }
  | { readonly status: "stopping" };

type RecordingUpload =
  | { readonly status: "uploading" }
  | { readonly status: "saved"; readonly saved: AndroidPreviewRecording }
  | { readonly status: "error"; readonly message: string };

interface RecordingOutcome {
  readonly id: number;
  readonly url: string;
  readonly fileName: string;
  readonly recorded: RecordedComparisonBlob;
  readonly upload: RecordingUpload;
}

const IDLE: RecorderPhase = { status: "idle" };

function localStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Owns one comparison recording at a time: starting the tab capture, the finished blob, and its
 * upload to the environment. Hiding or unmounting the comparison stops a running recording; a
 * recording that ends after the panel is gone still uploads and reports by toast.
 */
export function useComparisonRecorder(input: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
  readonly label: string;
}) {
  const [phase, setPhase] = useState<RecorderPhase>(IDLE);
  const [outcome, setOutcome] = useState<RecordingOutcome | null>(null);
  const handleRef = useRef<ComparisonRecordingHandle | null>(null);
  const liveRef = useRef(false);
  const urlRef = useRef<string | null>(null);
  const { environmentId, active } = input;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the browser's tab capture when the comparison is hidden or unmounts
  useEffect(() => {
    if (!active) return;
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      void handleRef.current?.stop();
    };
  }, [active]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the last recording's object URL when the panel unmounts
  useEffect(
    () => () => {
      if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    },
    [],
  );

  const releaseUrl = () => {
    if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
  };

  const finish = (recorded: RecordedComparisonBlob, stem: string) => {
    handleRef.current = null;
    setPhase(IDLE);
    if (recorded.blob.size === 0) {
      toastManager.add({ type: "warning", title: m(msg("The recording was empty.")) });
      return;
    }
    const upload = uploadAndroidRecording(environmentId, {
      blob: recorded.blob,
      mimeType: recorded.mimeType,
      name: stem,
    });
    if (!liveRef.current) {
      void upload.then((result) =>
        toastManager.add(
          result.ok
            ? {
                type: "success",
                title: m(msg("Comparison recording saved")),
                description: result.value.path,
              }
            : {
                type: "error",
                title: m(msg("Couldn't save the comparison recording")),
                description: result.message,
              },
        ),
      );
      return;
    }
    const id = Date.now();
    const url = URL.createObjectURL(recorded.blob);
    releaseUrl();
    urlRef.current = url;
    setOutcome({
      id,
      url,
      fileName: `${stem}-${localStamp(new Date())}.${recorded.extension}`,
      recorded,
      upload: { status: "uploading" },
    });
    void upload.then((result) =>
      setOutcome((current) =>
        current?.id === id
          ? {
              ...current,
              upload: result.ok
                ? { status: "saved", saved: result.value }
                : { status: "error", message: result.message },
            }
          : current,
      ),
    );
  };

  const start = (stageElement: HTMLElement | null) => {
    if (stageElement === null || phase.status !== "idle") return;
    const stem = recordingFileStem(input.label);
    setPhase({ status: "starting" });
    void startComparisonRecording({
      stageElement,
      onStop: (recorded) => finish(recorded, stem),
      onWarning: () =>
        toastManager.add({
          type: "warning",
          title: m(msg("Recording stops in one minute")),
          description: m(msg("Comparison recordings are limited to ten minutes.")),
        }),
    }).then((started) => {
      if (!started.ok) {
        setPhase(IDLE);
        if (started.reason === "failed") {
          toastManager.add({
            type: "error",
            title: m(msg("Couldn't start the comparison recording")),
            description: started.message,
          });
        }
        return;
      }
      handleRef.current = started.handle;
      if (!liveRef.current) {
        void started.handle.stop();
        return;
      }
      setPhase({ status: "recording", startedAt: Date.now() });
    });
  };

  const stop = () => {
    const handle = handleRef.current;
    if (handle === null) return;
    setPhase({ status: "stopping" });
    void handle.stop();
  };

  const dismiss = () => {
    releaseUrl();
    setOutcome(null);
  };

  return { phase, outcome, start, stop, dismiss };
}

type ComparisonRecorder = ReturnType<typeof useComparisonRecorder>;

function RecordingClock(props: { readonly startedAt: number }) {
  const seconds = useElapsedSeconds(props.startedAt);
  return (
    <span className="flex items-center gap-1.5 font-mono text-foreground text-xs tabular-nums">
      <span aria-hidden className="size-2 rounded-full bg-destructive" />
      {formatRecordingClock(seconds)}
    </span>
  );
}

/** Starts and stops a comparison recording; explains why when this client can't record. */
export function AndroidRecordButton(props: {
  readonly recorder: ComparisonRecorder;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const { phase } = props.recorder;
  const support = detectRecordingSupport();
  if (!support.supported) {
    const reason =
      support.reason === "desktop"
        ? gt`Comparison recording needs Chrome or Edge in this build. Open T3 Code in one of them to record.`
        : gt`This browser can't record a tab. Use Chrome or Edge to record comparisons.`;
    return (
      <SharedTooltipTrigger render={<span className="inline-flex" />} label={reason}>
        <Button variant="outline" size="xs" disabled aria-label={reason}>
          <VideoIcon />
          <span className="@max-[440px]/android-preview:sr-only">
            <T>Start comparison recording</T>
          </span>
        </Button>
      </SharedTooltipTrigger>
    );
  }
  if (phase.status === "recording" || phase.status === "stopping") {
    return (
      <div className="flex items-center gap-1.5">
        {phase.status === "recording" ? <RecordingClock startedAt={phase.startedAt} /> : null}
        <Button
          variant="destructive-outline"
          size="xs"
          disabled={phase.status === "stopping"}
          onClick={props.recorder.stop}
        >
          {phase.status === "stopping" ? <Spinner size="sm" tone="muted" /> : <SquareIcon />}
          <T>Stop recording</T>
        </Button>
      </div>
    );
  }
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={phase.status === "starting"}
      onClick={props.onStart}
      aria-label={gt`Start comparison recording`}
    >
      {phase.status === "starting" ? <Spinner size="sm" tone="muted" /> : <CircleIcon />}
      <span className="@max-[440px]/android-preview:sr-only">
        <T>Start comparison recording</T>
      </span>
    </Button>
  );
}

/** The finished recording: download it at once, and find the copy the environment saved. */
export function AndroidRecordingResult(props: {
  readonly environmentId: EnvironmentId;
  readonly recorder: ComparisonRecorder;
}) {
  const gt = useGT();
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor);
  const { outcome } = props.recorder;
  if (outcome === null) return null;

  const { upload, recorded } = outcome;
  const saved = upload.status === "saved" ? upload.saved : null;
  const revealLabel =
    saved !== null &&
    canOperate &&
    config?.shellRevealInFileManager === true &&
    config.availableEditors.includes("file-manager")
      ? config.shellRevealInFileManagerKind === undefined
        ? revealInFileExplorerLabelForOs(config.environment.platform.os, messages)
        : revealInFileExplorerLabelForKind(config.shellRevealInFileManagerKind, messages)
      : null;
  const mp4 = (saved?.mimeType ?? recorded.mimeType).startsWith("video/mp4");
  const fileName = saved?.fileName ?? outcome.fileName;
  const size = formatBytes(saved?.sizeBytes ?? recorded.blob.size);
  const seconds = Math.round(recorded.durationMs / 1_000);
  const copyPath = (path: string) =>
    void writeTextToClipboard(path).then(
      () => toastManager.add({ type: "success", title: m(msg("Copied to clipboard")) }),
      () => toastManager.add({ type: "error", title: m(msg("Couldn't copy to the clipboard")) }),
    );

  return (
    <Alert variant={upload.status === "error" ? "warning" : "default"} size="compact">
      <VideoIcon />
      <AlertTitle>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate font-mono">{fileName}</span>
          <Badge variant="outline" size="sm">
            {mp4 ? "MP4" : "WebM"}
          </Badge>
          <span className="text-muted-foreground tabular-nums">
            {size} · {formatRecordingClock(seconds)}
          </span>
          {upload.status === "uploading" ? (
            <span className="flex items-center gap-1 text-muted-foreground">
              <Spinner size="sm" tone="muted" />
              <T>Saving to the environment…</T>
            </span>
          ) : null}
          {saved?.transcoded ? (
            <Badge variant="success" size="sm">
              <T>Converted to MP4</T>
            </Badge>
          ) : null}
        </span>
      </AlertTitle>
      {upload.status === "error" ? (
        <AlertDescription>
          <T>
            Couldn't save it on the environment: <Var>{upload.message}</Var>. The download still
            works.
          </T>
        </AlertDescription>
      ) : null}
      {saved !== null && saved.warnings.length > 0 ? (
        <AlertDescription>
          {saved.warnings.map((warning) => (
            <span key={warning}>{warning}</span>
          ))}
        </AlertDescription>
      ) : null}
      <AlertAction>
        <Button
          variant="outline"
          size="xs"
          onClick={() => downloadRecording(outcome.url, outcome.fileName)}
        >
          <DownloadIcon />
          <T>Download</T>
        </Button>
        {saved !== null && revealLabel !== null ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              void openInEditor({
                environmentId: props.environmentId,
                input: { cwd: saved.path, editor: "file-manager", reveal: true },
              })
            }
          >
            <FolderOpenIcon />
            {revealLabel}
          </Button>
        ) : null}
        {saved !== null ? (
          <SharedTooltipTrigger
            label={saved.path}
            render={<Button variant="ghost" size="xs" onClick={() => copyPath(saved.path)} />}
          >
            <CopyIcon />
            <T>Copy path</T>
          </SharedTooltipTrigger>
        ) : null}
        <SharedTooltipTrigger
          label={gt`Dismiss`}
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Dismiss`}
              onClick={props.recorder.dismiss}
            />
          }
        >
          <XIcon />
        </SharedTooltipTrigger>
      </AlertAction>
    </Alert>
  );
}
