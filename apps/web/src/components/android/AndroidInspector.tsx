import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, FileCode2Icon, Grid3x3Icon, PointerIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  type AndroidAuditIssue,
  type AndroidAuditMeasure,
  type AndroidComponentTree,
  type AndroidTreeNode,
  formatDp,
  pxToDp,
} from "./androidPreviewAudit";

const MAX_TREE_ROWS = 600;

const MEASURE_LABELS = {
  width: msg({ context: "layout dimension" })`width`,
  height: msg({ context: "layout dimension" })`height`,
  left: msg({ context: "offset from the parent's left edge" })`left`,
  top: msg({ context: "offset from the parent's top edge" })`top`,
  right: msg({ context: "offset from the parent's right edge" })`right`,
  bottom: msg({ context: "offset from the parent's bottom edge" })`bottom`,
  gap: msg({ context: "space between sibling layout elements" })`gap`,
} satisfies Record<AndroidAuditMeasure, unknown>;

function IssueRow(props: {
  readonly issue: AndroidAuditIssue;
  readonly node: AndroidTreeNode | undefined;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const messages = useMessages();
  const { issue } = props;
  return (
    <button
      type="button"
      onClick={props.onSelect}
      className={cn(
        "flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent/60",
        props.selected && "bg-accent",
      )}
    >
      {issue.kind === "off-grid" ? (
        <Grid3x3Icon className="mt-0.5 size-3.5 shrink-0 text-warning" />
      ) : (
        <PointerIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      )}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate font-medium text-foreground">{props.node?.name}</span>
        <span className="text-muted-foreground">
          {issue.kind === "off-grid" ? (
            <T>
              Off the 4dp grid:{" "}
              <Var>
                {issue.measures
                  .map(({ measure, dp }) => `${messages(MEASURE_LABELS[measure])} ${formatDp(dp)}`)
                  .join(", ")}
              </Var>
            </T>
          ) : (
            <T>
              Touch target <Var>{formatDp(issue.widthDp).slice(0, -2)}</Var>×
              <Var>{formatDp(issue.heightDp)}</Var> is under 48×48dp
            </T>
          )}
        </span>
      </span>
      {issue.kind === "hit-target" && issue.heuristic ? (
        <Badge variant="outline" size="sm" className="ms-auto">
          <T>By name</T>
        </Badge>
      ) : null}
    </button>
  );
}

function SelectedNodeDetails(props: {
  readonly node: AndroidTreeNode;
  readonly tree: AndroidComponentTree;
  readonly parent: AndroidTreeNode | undefined;
  readonly sourcePath: string | undefined;
  readonly onOpenSource: (relativePath: string, line: number) => void;
}) {
  const { node, tree } = props;
  const dp = (px: number) => formatDp(pxToDp(px, tree.densityDpi));
  const parent = props.parent?.bounds ?? {
    left: 0,
    top: 0,
    right: tree.width,
    bottom: tree.height,
  };
  const location = node.sourceLocation;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs">
      <span className="font-medium text-foreground">{node.name}</span>
      <span className="font-mono text-muted-foreground tabular-nums">
        {dp(node.bounds.width).slice(0, -2)}×{dp(node.bounds.height)}
      </span>
      <span className="font-mono text-muted-foreground tabular-nums">
        L {dp(node.bounds.left - parent.left)} · T {dp(node.bounds.top - parent.top)} · R{" "}
        {dp(parent.right - node.bounds.right)} · B {dp(parent.bottom - node.bounds.bottom)}
      </span>
      {location && props.sourcePath ? (
        <Button
          variant="link"
          size="micro"
          onClick={() => props.onOpenSource(props.sourcePath!, location.lineNumber)}
        >
          <FileCode2Icon />
          <span className="font-mono">
            {location.fileName}:{location.lineNumber}
          </span>
        </Button>
      ) : location ? (
        <span className="font-mono text-muted-foreground">
          {location.fileName}:{location.lineNumber}
        </span>
      ) : null}
    </div>
  );
}

/** Issues and the component tree under the canvas; picking either selects the node there. */
export function AndroidInspector(props: {
  readonly tree: AndroidComponentTree;
  readonly issues: readonly AndroidAuditIssue[];
  readonly selectedId: string | null;
  readonly onSelect: (nodeId: string | null) => void;
  readonly sourceFileMap: Readonly<Record<string, string>>;
  readonly onOpenSource: (relativePath: string, line: number) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<"issues" | "tree">(props.issues.length > 0 ? "issues" : "tree");
  const { tree } = props;
  const byId = new Map(tree.nodes.map((node) => [node.id, node]));
  const selected = props.selectedId === null ? undefined : byId.get(props.selectedId);
  const flagged = new Set(props.issues.map((issue) => issue.nodeId));
  const rows = tree.nodes.slice(0, MAX_TREE_ROWS);
  return (
    <section className="flex max-h-[42%] min-h-0 shrink-0 flex-col border-t bg-background">
      <div className="flex flex-wrap items-center gap-1.5 px-2 py-1">
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="group"
        >
          <ChevronDownIcon className={cn(!open && "-rotate-90")} />
          <T>Inspector</T>
        </Button>
        <ToggleGroup
          value={[tab]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "issues" || next === "tree") setTab(next);
            setOpen(true);
          }}
          aria-label={gt`Inspector view`}
        >
          <ToggleGroupItem value="issues">
            <T>
              Issues <Var>{props.issues.length}</Var>
            </T>
          </ToggleGroupItem>
          <ToggleGroupItem value="tree">
            <T>Tree</T>
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {open ? (
        <>
          {selected ? (
            <SelectedNodeDetails
              node={selected}
              tree={tree}
              parent={selected.parentId === null ? undefined : byId.get(selected.parentId)}
              sourcePath={
                selected.sourceLocation
                  ? props.sourceFileMap[selected.sourceLocation.fileName]
                  : undefined
              }
              onOpenSource={props.onOpenSource}
            />
          ) : null}
          <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-1">
            {tab === "issues" ? (
              props.issues.length === 0 ? (
                <p className="px-2 py-3 text-center text-muted-foreground text-xs">
                  <T>No layout issues: every size, offset and gap is on the 4dp grid.</T>
                </p>
              ) : (
                props.issues.map((issue) => (
                  <IssueRow
                    key={`${issue.nodeId}:${issue.kind}`}
                    issue={issue}
                    node={byId.get(issue.nodeId)}
                    selected={issue.nodeId === props.selectedId}
                    onSelect={() => props.onSelect(issue.nodeId)}
                  />
                ))
              )
            ) : (
              <div role="tree" aria-label={gt`Component tree`}>
                {rows.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    role="treeitem"
                    aria-selected={node.id === props.selectedId}
                    onClick={() => props.onSelect(node.id === props.selectedId ? null : node.id)}
                    className={cn(
                      "flex h-6 w-full cursor-pointer items-center gap-2 rounded-sm pe-2 text-left text-xs hover:bg-accent/60",
                      node.id === props.selectedId && "bg-accent",
                    )}
                    style={{ paddingInlineStart: 8 + Math.min(node.depth, 16) * 12 }}
                  >
                    <span className="min-w-0 truncate text-foreground">{node.name}</span>
                    {flagged.has(node.id) ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                    ) : null}
                    <span className="ms-auto shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                      {formatDp(pxToDp(node.bounds.width, tree.densityDpi)).slice(0, -2)}×
                      {formatDp(pxToDp(node.bounds.height, tree.densityDpi))}
                    </span>
                  </button>
                ))}
                {tree.nodes.length > rows.length ? (
                  <p className="px-2 py-1.5 text-muted-foreground text-xs">
                    {gt`${plural(
                      { count: tree.nodes.length - rows.length },
                      {
                        one: part`${{ count: tree.nodes.length - rows.length }} more node is not listed.`,
                        other: part`${{ count: tree.nodes.length - rows.length }} more nodes are not listed.`,
                      },
                    )}`}
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
