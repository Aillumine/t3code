import { useGT } from "gt-react";
import { type MouseEvent as ReactMouseEvent, useState } from "react";

import { cn } from "~/lib/utils";
import { Spinner } from "../ui/spinner";
import {
  type AndroidAuditIssue,
  type AndroidBounds,
  type AndroidComponentTree,
  type AndroidTreeNode,
  formatDp,
  hitTestComponentTree,
  overlayNodes,
  pxToDp,
} from "./androidPreviewAudit";

const percent = (value: number, total: number) => `${(value / total) * 100}%`;

function boxStyle(bounds: AndroidBounds, tree: AndroidComponentTree) {
  return {
    left: percent(bounds.left, tree.width),
    top: percent(bounds.top, tree.height),
    width: percent(bounds.width, tree.width),
    height: percent(bounds.height, tree.height),
  };
}

const sizeLabel = (bounds: AndroidBounds, densityDpi: number) =>
  `${formatDp(pxToDp(bounds.width, densityDpi)).slice(0, -2)}×${formatDp(
    pxToDp(bounds.height, densityDpi),
  )}`;

/** Dashed rulers from the selected box to its parent's edges, labelled in dp. */
function OffsetRulers(props: {
  readonly node: AndroidTreeNode;
  readonly parent: AndroidBounds;
  readonly tree: AndroidComponentTree;
}) {
  const { node, parent, tree } = props;
  const box = node.bounds;
  const midX = box.left + box.width / 2;
  const midY = box.top + box.height / 2;
  const rulers = [
    { key: "left", from: parent.left, to: box.left, at: midY, horizontal: true },
    { key: "right", from: box.right, to: parent.right, at: midY, horizontal: true },
    { key: "top", from: parent.top, to: box.top, at: midX, horizontal: false },
    { key: "bottom", from: box.bottom, to: parent.bottom, at: midX, horizontal: false },
  ].filter((ruler) => ruler.to - ruler.from > 0);
  return (
    <>
      {rulers.map((ruler) => (
        <div
          key={ruler.key}
          className={cn(
            "absolute flex items-center justify-center border-info",
            ruler.horizontal ? "h-0 border-t border-dashed" : "w-0 border-l border-dashed",
          )}
          style={
            ruler.horizontal
              ? {
                  left: percent(ruler.from, tree.width),
                  width: percent(ruler.to - ruler.from, tree.width),
                  top: percent(ruler.at, tree.height),
                }
              : {
                  top: percent(ruler.from, tree.height),
                  height: percent(ruler.to - ruler.from, tree.height),
                  left: percent(ruler.at, tree.width),
                }
          }
        >
          <span className="whitespace-nowrap rounded-sm bg-info px-1 font-mono text-3xs text-white leading-4">
            {formatDp(pxToDp(ruler.to - ruler.from, tree.densityDpi))}
          </span>
        </div>
      ))}
    </>
  );
}

/**
 * The render at true dp size times `zoom`, with the inspector drawn over it. Boxes are placed in
 * percent of the tree's pixel size, so they track the image at any zoom without re-measuring.
 */
export function AndroidRenderCanvas(props: {
  readonly image:
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly url: string }
    | { readonly status: "error"; readonly message: string };
  readonly widthPx: number;
  readonly heightPx: number;
  readonly densityDpi: number;
  readonly zoom: number;
  readonly tree: AndroidComponentTree | null;
  readonly issues: readonly AndroidAuditIssue[];
  readonly inspect: boolean;
  readonly audit: boolean;
  readonly selectedId: string | null;
  readonly onSelect: (nodeId: string | null) => void;
}) {
  const gt = useGT();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const { tree, zoom } = props;
  const widthCss = (props.widthPx * 160 * zoom) / props.densityDpi;
  const heightCss = (props.heightPx * 160 * zoom) / props.densityDpi;
  const byId = new Map(tree?.nodes.map((node) => [node.id, node]));
  const hovered = props.inspect && hoveredId !== null ? byId.get(hoveredId) : undefined;
  const selected = props.selectedId === null ? undefined : byId.get(props.selectedId);
  const parentOf = (node: AndroidTreeNode): AndroidBounds | null => {
    if (tree === null) return null;
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    return (
      parent?.bounds ?? {
        left: 0,
        top: 0,
        right: tree.width,
        bottom: tree.height,
        width: tree.width,
        height: tree.height,
      }
    );
  };
  const issuesByNode = new Map<string, AndroidAuditIssue[]>();
  for (const issue of props.audit ? props.issues : []) {
    const list = issuesByNode.get(issue.nodeId);
    if (list) list.push(issue);
    else issuesByNode.set(issue.nodeId, [issue]);
  }
  const flagged =
    props.audit && tree !== null
      ? overlayNodes(tree, props.issues).flatMap((node) => {
          const issues = issuesByNode.get(node.id);
          return issues === undefined ? [] : [{ node, issues }];
        })
      : [];
  const nodeAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (tree === null) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = ((event.clientX - rect.left) / rect.width) * tree.width;
    const y = ((event.clientY - rect.top) / rect.height) * tree.height;
    return hitTestComponentTree(tree.nodes, x, y);
  };
  const interactive = tree !== null && (props.inspect || props.audit);
  const selectedParent = selected ? parentOf(selected) : null;
  return (
    <div
      className="relative shrink-0 bg-background shadow-sm ring-1 ring-border"
      style={{ width: widthCss, height: heightCss }}
    >
      {props.image.status === "ready" ? (
        <img
          src={props.image.url}
          alt={gt`Rendered Compose preview`}
          draggable={false}
          className="absolute inset-0 size-full select-none"
        />
      ) : props.image.status === "loading" ? (
        <div className="absolute inset-0 flex items-center justify-center">
          <Spinner size="md" tone="muted" />
        </div>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center p-3 text-center text-muted-foreground text-xs">
          {props.image.message}
        </div>
      )}
      {tree !== null ? (
        <div
          aria-hidden
          className={cn(
            "absolute inset-0",
            interactive ? "cursor-crosshair" : "pointer-events-none",
          )}
          onPointerMove={(event) => {
            if (!props.inspect) return;
            const id = nodeAt(event)?.id ?? null;
            if (id !== hoveredId) setHoveredId(id);
          }}
          onPointerLeave={() => setHoveredId(null)}
          onClick={(event) => {
            if (!interactive) return;
            const id = nodeAt(event)?.id ?? null;
            props.onSelect(id === props.selectedId ? null : id);
          }}
        >
          {flagged.map(({ node, issues }) =>
            issues.map((issue) => (
              <div
                key={`${node.id}:${issue.kind}`}
                className={cn(
                  "pointer-events-none absolute border",
                  issue.kind === "off-grid" ? "border-warning border-dashed" : "border-destructive",
                )}
                style={boxStyle(
                  issue.kind === "hit-target" ? (node.touchBounds ?? node.bounds) : node.bounds,
                  tree,
                )}
              />
            )),
          )}
          {selected && selectedParent ? (
            <>
              <div
                className="pointer-events-none absolute border border-dashed border-info/70"
                style={boxStyle(selectedParent, tree)}
              />
              <div
                className="pointer-events-none absolute bg-primary/10 outline-2 outline-primary -outline-offset-1"
                style={boxStyle(selected.bounds, tree)}
              />
              <div className="pointer-events-none absolute inset-0">
                <OffsetRulers node={selected} parent={selectedParent} tree={tree} />
              </div>
            </>
          ) : null}
          {hovered ? (
            <div
              className="pointer-events-none absolute outline-1 outline-primary -outline-offset-1"
              style={boxStyle(hovered.bounds, tree)}
            >
              <span
                className={cn(
                  "absolute left-0 whitespace-nowrap rounded-sm bg-foreground px-1 font-mono text-3xs text-background leading-4",
                  hovered.bounds.top / tree.height < 0.06
                    ? "top-full mt-0.5"
                    : "bottom-full mb-0.5",
                )}
              >
                {hovered.name} · {sizeLabel(hovered.bounds, tree.densityDpi)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
