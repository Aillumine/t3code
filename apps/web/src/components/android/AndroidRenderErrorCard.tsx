import type { AndroidPreviewRenderResult } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, CopyIcon, FileCode2Icon, MessageSquarePlusIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

type RenderEntry = AndroidPreviewRenderResult["results"][number];

const MAX_PROMPT_STACK_LINES = 30;

/** A concise English debugging request for the agent; never sent until the user sends it. */
export function androidRenderDebugPrompt(input: {
  readonly module: string;
  readonly entry: RenderEntry;
  readonly sourcePath: string | undefined;
  readonly sourceLine: number | undefined;
}): string {
  const { entry } = input;
  const lines = [
    `The Jetpack Compose preview \`${entry.methodFqn}\` in Gradle module \`${input.module}\` ${
      entry.status === "error" ? "failed to render" : "rendered with errors"
    }.`,
  ];
  if (input.sourcePath) {
    lines.push(
      `Source: ${input.sourcePath}${input.sourceLine === undefined ? "" : `:${input.sourceLine}`}`,
    );
  }
  lines.push("", "Renderer issues:");
  for (const issue of entry.issues) {
    lines.push(`- [${issue.severity}]${issue.type ? ` ${issue.type}:` : ""} ${issue.message}`);
    if (issue.stackTrace) {
      const stack = issue.stackTrace.split("\n").slice(0, MAX_PROMPT_STACK_LINES);
      lines.push("  ```", ...stack.map((line) => `  ${line}`), "  ```");
    }
  }
  if (entry.issues.length === 0) lines.push("- The renderer returned no image and no details.");
  lines.push("", "Find the cause and fix it so the preview renders cleanly.");
  return lines.join("\n");
}

export function AndroidRenderErrorCard(props: {
  readonly entry: RenderEntry;
  readonly onSendToThread: () => void;
  readonly onCopy: () => void;
  readonly onOpenSource: (() => void) | null;
}) {
  const gt = useGT();
  const { entry } = props;
  const failed = entry.status === "error";
  const errors = entry.issues.filter((issue) => issue.severity === "ERROR");
  const summary = (errors[0] ?? entry.issues[0])?.message;
  return (
    <Alert variant={failed ? "error" : "warning"} size="compact" controlAlignment="first-line">
      <AlertTitle>{failed ? <T>Render failed</T> : <T>Rendered with errors</T>}</AlertTitle>
      <AlertDescription>
        {summary ? (
          <span className="line-clamp-3 break-words font-mono text-2xs">{summary}</span>
        ) : (
          <T>The renderer returned no image and no details.</T>
        )}
        {entry.issues.length > 0 ? (
          <Collapsible>
            <CollapsibleTrigger
              render={<Button variant="ghost" size="micro" className="group -ms-1.5" />}
            >
              <ChevronDownIcon className="-rotate-90 group-data-panel-open:rotate-0" />
              {failed ? <T>Stack trace</T> : <T>Details</T>}
            </CollapsibleTrigger>
            <CollapsiblePanel animate={false}>
              <div className="mt-1.5 flex max-h-56 flex-col gap-2 overflow-auto rounded-md bg-background/60 p-2">
                {entry.issues.map((issue) => (
                  <div
                    key={`${issue.severity}:${issue.type}:${issue.message}`}
                    className="flex flex-col gap-1"
                  >
                    <span className="font-mono text-2xs text-foreground">
                      {issue.severity}
                      {issue.type ? ` · ${issue.type}` : ""}: {issue.message}
                    </span>
                    {issue.stackTrace ? (
                      <pre className="whitespace-pre font-mono text-3xs leading-4 text-muted-foreground">
                        {issue.stackTrace}
                      </pre>
                    ) : null}
                  </div>
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="outline" size="xs" onClick={props.onSendToThread}>
            <MessageSquarePlusIcon />
            <T>Send to thread</T>
          </Button>
          <Button variant="ghost" size="xs" onClick={props.onCopy} aria-label={gt`Copy error`}>
            <CopyIcon />
            <T>Copy</T>
          </Button>
          {props.onOpenSource ? (
            <Button variant="ghost" size="xs" onClick={props.onOpenSource}>
              <FileCode2Icon />
              <T>
                Open <Var>{entry.methodFqn.split(".").at(-1)}</Var>
              </T>
            </Button>
          ) : null}
        </div>
      </AlertDescription>
    </Alert>
  );
}
