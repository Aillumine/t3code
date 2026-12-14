import {
  type AndroidPreviewDebugBackground,
  type AndroidPreviewExtractBackgroundsRequest,
  type AndroidPreviewExtractedBackgrounds,
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import {
  CopyIcon,
  GlobeIcon,
  ImageIcon,
  ImagePlusIcon,
  LayoutTemplateIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactElement, type ReactNode, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  type AndroidDebugBackgroundTarget,
  androidBackgroundImportSource,
  androidBackgroundPreviewUrl,
  androidDebugBackgroundPrompt,
  androidDrawableSize,
  androidDrawableSnippet,
  parseAndroidH5Url,
} from "./androidDebugDrawables";
import {
  extractAndroidHandoffBackgrounds,
  importAndroidDebugBackground,
  removeAndroidDebugBackground,
} from "./androidPreviewApi";
import { useAndroidDebugBackgrounds } from "./useAndroidPreviewData";

type Scan =
  | { readonly status: "idle" }
  | { readonly status: "scanning" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "ready";
      readonly request: AndroidPreviewExtractBackgroundsRequest;
      readonly extracted: AndroidPreviewExtractedBackgrounds;
      readonly origin: string;
    };

/** Explains a write action this session can't take; a disabled button shows no tooltip itself. */
function WriteGate(props: {
  readonly canWrite: boolean;
  readonly label: string;
  readonly children: ReactElement;
}) {
  if (props.canWrite) return props.children;
  return (
    <SharedTooltipTrigger label={props.label} render={<span className="inline-flex" />}>
      {props.children}
    </SharedTooltipTrigger>
  );
}

function SectionTitle(props: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2">
      <h3 className="min-w-0 flex-1 truncate font-medium text-xs">{props.children}</h3>
      {props.action ?? null}
    </div>
  );
}

/**
 * Finds background images in an H5 prototype's source and copies one into the module's
 * `src/debug/res/drawable-nodpi`, where Compose previews can use it and release builds never see it.
 */
export function AndroidDebugBackgrounds(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly module: string;
  readonly h5Url: string | null;
  readonly activeDemo: { readonly id: string; readonly title: string } | null;
  readonly target: AndroidDebugBackgroundTarget | null;
  readonly onUseAsH5Url: (url: string) => void;
  readonly onAppendToComposer: (prompt: string) => void;
  readonly onCopy: (text: string) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId, module } = props;
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const list = useAndroidDebugBackgrounds(environmentId, threadId, module);
  const listed = list.load.status === "ready" ? list.load.value : null;
  const items = listed?.items ?? [];
  const [open, setOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [scan, setScan] = useState<Scan>({ status: "idle" });
  const [pickedUrl, setPickedUrl] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const scanSeq = useRef(0);

  const urlText = urlDraft ?? props.h5Url ?? "";
  const candidates = scan.status === "ready" ? scan.extracted.candidates : [];
  const picked =
    candidates.find((candidate) => candidate.url === pickedUrl) ?? candidates[0] ?? null;
  const resourceName = nameDraft ?? picked?.suggestedName ?? "";
  const directory = listed?.directoryRelativePath ?? `${module}/src/debug/res/drawable-nodpi`;
  const writeDenied = gt`This session can't write files on this environment.`;

  const runScan = (request: AndroidPreviewExtractBackgroundsRequest) => {
    scanSeq.current += 1;
    const seq = scanSeq.current;
    setScan({ status: "scanning" });
    setPickedUrl(null);
    setNameDraft(null);
    void extractAndroidHandoffBackgrounds(environmentId, request).then((result) => {
      if (seq !== scanSeq.current) return;
      setScan(
        result.ok
          ? { status: "ready", request, ...result.value }
          : { status: "error", message: result.message },
      );
    });
  };
  const readUrl = () => {
    const url = parseAndroidH5Url(urlText);
    setInvalid(url === null);
    return url;
  };
  const scanUrl = () => {
    const url = readUrl();
    if (url !== null) runScan({ kind: "url", url });
  };
  const compareUrl = () => {
    const url = readUrl();
    if (url !== null) props.onUseAsH5Url(url);
  };
  const importPicked = () => {
    if (scan.status !== "ready" || picked === null || !canWrite) return;
    setImporting(true);
    void importAndroidDebugBackground(environmentId, {
      threadId,
      module,
      source: androidBackgroundImportSource(scan.request, picked),
      resourceName: resourceName.trim(),
    }).then((result) => {
      setImporting(false);
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: m(msg("Couldn't import the background")),
          description: result.message,
        });
        return;
      }
      const drawableRef = result.value.drawableRef;
      toastManager.add({
        type: "success",
        title: m(msg`Imported ${{ drawableRef }}`),
        description: m(msg("Debug builds only. Release builds stay unchanged.")),
      });
      setNameDraft(null);
      list.reload();
    });
  };
  const remove = (item: AndroidPreviewDebugBackground) => {
    if (!canWrite) return;
    setDeleting(item.fileName);
    void removeAndroidDebugBackground(environmentId, {
      threadId,
      module,
      fileName: item.fileName,
    }).then((result) => {
      setDeleting(null);
      list.reload();
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: m(msg("Couldn't delete the background")),
          description: result.message,
        });
        return;
      }
      const fileName = item.fileName;
      toastManager.add({
        type: "success",
        title: result.value.deleted
          ? m(msg`Deleted ${{ fileName }}`)
          : m(msg`${{ fileName }} was already gone`),
      });
    });
  };
  const sendToThread = (item: AndroidPreviewDebugBackground) =>
    props.onAppendToComposer(androidDebugBackgroundPrompt({ module, item, target: props.target }));

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button variant="ghost" size="xs" aria-label={gt`Debug background images`} />}
      >
        <ImagePlusIcon />
        <span className="@max-[440px]/android-preview:sr-only">
          <T context="short for debug background image">Debug bg</T>
        </span>
        {items.length > 0 ? (
          <Badge variant="secondary" size="sm">
            {items.length}
          </Badge>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg" padding="compact">
        <div className="flex max-h-[min(40rem,75vh)] flex-col gap-3 overflow-y-auto">
          <section className="flex flex-col gap-1.5">
            <form
              className="flex flex-col gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                scanUrl();
              }}
            >
              <label htmlFor="android-debug-bg-url" className="font-medium text-xs">
                <T>H5 prototype URL</T>
              </label>
              <div className="flex gap-1.5">
                <Input
                  id="android-debug-bg-url"
                  size="sm"
                  type="url"
                  inputMode="url"
                  placeholder="https://..."
                  value={urlText}
                  aria-invalid={invalid || undefined}
                  onChange={(event) => {
                    setUrlDraft(event.currentTarget.value);
                    setInvalid(false);
                  }}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={scan.status === "scanning"}
                >
                  <ScanSearchIcon />
                  <T>Scan source</T>
                </Button>
              </div>
              {invalid ? (
                <p className="text-destructive-foreground text-xs">
                  <T>Enter a full http:// or https:// address.</T>
                </p>
              ) : null}
            </form>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                variant="ghost"
                size="xs"
                disabled={urlText.trim() === "" || urlText.trim() === props.h5Url}
                onClick={compareUrl}
              >
                <GlobeIcon />
                <T>Use as H5 compare URL</T>
              </Button>
              {props.activeDemo ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={scan.status === "scanning"}
                  onClick={() =>
                    props.activeDemo && runScan({ kind: "demo", demoId: props.activeDemo.id })
                  }
                >
                  <LayoutTemplateIcon />
                  <span className="min-w-0 truncate">
                    <T>
                      Scan active demo <Var>{props.activeDemo.title}</Var>
                    </T>
                  </span>
                </Button>
              ) : null}
            </div>
          </section>

          {scan.status === "idle" ? null : (
            <section className="flex flex-col gap-1.5 border-t pt-2">
              <SectionTitle>
                <T>Background candidates</T>
                {scan.status === "ready" ? (
                  <span className="ms-1.5 font-normal text-muted-foreground">
                    {scan.extracted.pageTitle ?? scan.extracted.sourceUrl}
                  </span>
                ) : null}
              </SectionTitle>
              {scan.status === "scanning" ? (
                <div className="flex items-center gap-2 text-muted-foreground text-xs">
                  <Spinner size="sm" tone="muted" />
                  <T>Scanning the page's HTML, CSS and scripts…</T>
                </div>
              ) : scan.status === "error" ? (
                <p className="text-destructive-foreground text-xs">{scan.message}</p>
              ) : candidates.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  <T>No background images found in this page's source.</T>
                </p>
              ) : (
                <>
                  <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                    {candidates.map((candidate, index) => {
                      const thumbnail = androidBackgroundPreviewUrl(
                        candidate.previewUrl,
                        scan.origin,
                      );
                      return (
                        <button
                          key={candidate.url}
                          type="button"
                          aria-pressed={candidate === picked}
                          onClick={() => {
                            setPickedUrl(candidate.url);
                            setNameDraft(null);
                          }}
                          className={cn(
                            "flex cursor-pointer items-center gap-2 rounded-md p-1 text-left text-xs hover:bg-accent/60",
                            candidate === picked && "bg-accent",
                          )}
                        >
                          <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-muted">
                            {thumbnail ? (
                              <img
                                src={thumbnail}
                                alt=""
                                loading="lazy"
                                referrerPolicy="no-referrer"
                                className="size-full object-cover"
                              />
                            ) : (
                              <ImageIcon className="size-4 text-muted-foreground" />
                            )}
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex min-w-0 items-center gap-1">
                              <span className="min-w-0 truncate font-mono">
                                {candidate.fileName}
                              </span>
                              {index === 0 ? (
                                <Badge variant="success" size="sm">
                                  <T>Top match</T>
                                </Badge>
                              ) : null}
                            </span>
                            <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                              <Badge variant="outline" size="sm">
                                {candidate.kind}
                              </Badge>
                              <span className="min-w-0 truncate">{candidate.reason}</span>
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                            {candidate.score}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <form
                    className="flex flex-col gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      importPicked();
                    }}
                  >
                    <label htmlFor="android-debug-bg-name" className="font-medium text-xs">
                      <T>Android resource name</T>
                    </label>
                    <div className="flex gap-1.5">
                      <Input
                        id="android-debug-bg-name"
                        size="sm"
                        spellCheck={false}
                        autoCapitalize="off"
                        placeholder="preview_handoff_background"
                        value={resourceName}
                        onChange={(event) => setNameDraft(event.currentTarget.value)}
                      />
                      <WriteGate canWrite={canWrite} label={writeDenied}>
                        <Button
                          type="submit"
                          size="sm"
                          disabled={
                            !canWrite || importing || picked === null || resourceName.trim() === ""
                          }
                        >
                          {importing ? <Spinner size="sm" /> : <ImagePlusIcon />}
                          <T>Import to Debug</T>
                        </Button>
                      </WriteGate>
                    </div>
                    <p className="text-muted-foreground text-xs">
                      <T>
                        <Var>{`${directory}/`}</Var> · Excluded from Release builds
                      </T>
                    </p>
                  </form>
                </>
              )}
            </section>
          )}

          <section className="flex flex-col gap-1.5 border-t pt-2">
            <SectionTitle
              action={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={list.reload}
                  aria-label={gt`Reload debug backgrounds`}
                >
                  <RefreshCwIcon />
                </Button>
              }
            >
              <T>Imported debug backgrounds</T>
            </SectionTitle>
            {list.load.status === "error" ? (
              <p className="text-destructive-foreground text-xs">{list.load.message}</p>
            ) : listed === null ? (
              <Spinner size="sm" tone="muted" />
            ) : items.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                <T>
                  Nothing in <Var>{`${directory}/`}</Var> yet.
                </T>
              </p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {items.map((item) => {
                  const size = androidDrawableSize(item);
                  return (
                    <div
                      key={item.fileName}
                      className="flex items-center gap-2 rounded-md p-1 text-xs hover:bg-accent/40"
                    >
                      <ImageIcon className="size-4 shrink-0 text-muted-foreground" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-mono">{item.drawableRef}</span>
                        <span className="text-muted-foreground tabular-nums">
                          {[size, formatBytes(item.sizeBytes)]
                            .filter((part) => part !== null)
                            .join(" · ")}
                        </span>
                        <span className="break-all font-mono text-2xs text-muted-foreground">
                          {item.relativePath}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <SharedTooltipTrigger
                          label={gt`Copy painterResource`}
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={gt`Copy painterResource`}
                              onClick={() =>
                                props.onCopy(androidDrawableSnippet(item.resourceName))
                              }
                            />
                          }
                        >
                          <CopyIcon />
                        </SharedTooltipTrigger>
                        <SharedTooltipTrigger
                          label={gt`Send to thread`}
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={gt`Send to thread`}
                              onClick={() => sendToThread(item)}
                            />
                          }
                        >
                          <MessageSquarePlusIcon />
                        </SharedTooltipTrigger>
                        <WriteGate canWrite={canWrite} label={writeDenied}>
                          <SharedTooltipTrigger
                            label={gt`Delete`}
                            render={
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Delete`}
                                disabled={!canWrite || deleting === item.fileName}
                                onClick={() => remove(item)}
                              />
                            }
                          >
                            {deleting === item.fileName ? <Spinner size="sm" /> : <Trash2Icon />}
                          </SharedTooltipTrigger>
                        </WriteGate>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
