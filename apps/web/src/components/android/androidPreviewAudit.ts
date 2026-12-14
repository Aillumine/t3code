export interface AndroidBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface AndroidTreeNode {
  /** Child indexes from the root, joined by `.`. */
  readonly id: string;
  readonly name: string;
  readonly bounds: AndroidBounds;
  readonly touchBounds: AndroidBounds | null;
  readonly sourceLocation: { readonly fileName: string; readonly lineNumber: number } | null;
  /** How the node was found to take clicks, or null when nothing says it does. */
  readonly clickable: "semantic" | "heuristic" | null;
  readonly parentId: string | null;
  readonly depth: number;
  readonly children: readonly AndroidTreeNode[];
}

export interface AndroidComponentTree {
  readonly width: number;
  readonly height: number;
  readonly densityDpi: number;
  readonly roots: readonly AndroidTreeNode[];
  /** Every node in pre-order. */
  readonly nodes: readonly AndroidTreeNode[];
}

const MAX_TREE_NODES = 5_000;
const MAX_TREE_DEPTH = 64;
const CLICKABLE_MODIFIER = /clickable|toggleable|selectable/i;
const CLICKABLE_SEMANTICS =
  /on\s?click|\b(?:Button|Checkbox|Switch|RadioButton|Tab|DropdownList)\b|clickable/i;
const CLICKABLE_NAME = /(?:Button|Checkbox|Switch|Chip|Tab|Clickable)$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function decodeBounds(value: unknown): AndroidBounds | null {
  if (!isRecord(value)) return null;
  const left = finite(value.left);
  const top = finite(value.top);
  const right = finite(value.right);
  const bottom = finite(value.bottom);
  if (left === null || top === null || right === null || bottom === null) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: finite(value.width) ?? right - left,
    height: finite(value.height) ?? bottom - top,
  };
}

/** Keys and string leaves of a loosely shaped CLI field, for pattern matching only. */
function textOf(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (depth > 3 || value === null || typeof value !== "object") return "";
  const parts = Array.isArray(value)
    ? value.map((entry) => textOf(entry, depth + 1))
    : Object.entries(value).map(([key, entry]) => `${key} ${textOf(entry, depth + 1)}`);
  return parts.join(" ");
}

const shortName = (name: string) => name.split(/[.$]/).at(-1) ?? name;

function clickableKind(
  raw: Record<string, unknown>,
  name: string,
  touchBounds: AndroidBounds | null,
): AndroidTreeNode["clickable"] {
  if (touchBounds !== null) return "semantic";
  if (raw.semantics !== undefined && CLICKABLE_SEMANTICS.test(textOf(raw.semantics))) {
    return "semantic";
  }
  if (raw.modifiers !== undefined && CLICKABLE_MODIFIER.test(textOf(raw.modifiers))) {
    return "semantic";
  }
  return CLICKABLE_NAME.test(name) ? "heuristic" : null;
}

/** Decodes the `android` CLI's component tree JSON; null when it is not one. */
export function decodeComponentTree(json: unknown): AndroidComponentTree | null {
  if (!isRecord(json) || !Array.isArray(json.components)) return null;
  const width = finite(json.width);
  const height = finite(json.height);
  const densityDpi = finite(json.densityDpi);
  if (width === null || height === null || densityDpi === null || densityDpi <= 0) return null;
  const nodes: AndroidTreeNode[] = [];
  const decode = (
    entries: readonly unknown[],
    parentId: string | null,
    depth: number,
  ): AndroidTreeNode[] => {
    const decoded: AndroidTreeNode[] = [];
    if (depth > MAX_TREE_DEPTH) return decoded;
    for (const [index, raw] of entries.entries()) {
      if (nodes.length >= MAX_TREE_NODES) break;
      if (!isRecord(raw)) continue;
      const bounds = decodeBounds(raw.bounds);
      if (bounds === null) continue;
      const name = shortName(typeof raw.name === "string" && raw.name ? raw.name : "Composable");
      const touchBounds = decodeBounds(raw.touchBounds);
      const source = isRecord(raw.sourceLocation) ? raw.sourceLocation : null;
      const lineNumber = finite(source?.lineNumber);
      const id = parentId === null ? String(index) : `${parentId}.${index}`;
      const children: AndroidTreeNode[] = [];
      const node: AndroidTreeNode = {
        id,
        name,
        bounds,
        touchBounds,
        sourceLocation:
          typeof source?.fileName === "string" && source.fileName && lineNumber !== null
            ? { fileName: source.fileName, lineNumber: Math.max(1, Math.trunc(lineNumber)) }
            : null,
        clickable: clickableKind(raw, name, touchBounds),
        parentId,
        depth,
        children,
      };
      nodes.push(node);
      decoded.push(node);
      if (Array.isArray(raw.children)) children.push(...decode(raw.children, id, depth + 1));
    }
    return decoded;
  };
  const roots = decode(json.components, null, 0);
  return { width, height, densityDpi, roots, nodes };
}

export const pxToDp = (px: number, densityDpi: number) => px / (densityDpi / 160);

/** One decimal at most: `16dp`, `6.5dp`. */
export function formatDp(dp: number): string {
  const rounded = Math.round(dp * 10) / 10;
  return `${Object.is(rounded, -0) ? 0 : rounded}dp`;
}

/** Half a pixel in dp: a dp value the renderer had to round to whole pixels still passes. */
const dpTolerance = (densityDpi: number) => 0.5 / (densityDpi / 160) + 1e-6;

export function isOnDpGrid(px: number, densityDpi: number, grid = 4): boolean {
  const dp = pxToDp(px, densityDpi);
  return Math.abs(dp - Math.round(dp / grid) * grid) <= dpTolerance(densityDpi);
}

export type AndroidAuditMeasure = "width" | "height" | "left" | "top" | "right" | "bottom" | "gap";

export type AndroidAuditIssue =
  | {
      readonly kind: "off-grid";
      readonly nodeId: string;
      readonly measures: ReadonlyArray<{
        readonly measure: AndroidAuditMeasure;
        readonly dp: number;
      }>;
    }
  | {
      readonly kind: "hit-target";
      readonly nodeId: string;
      readonly widthDp: number;
      readonly heightDp: number;
      readonly heuristic: boolean;
    };

const sameBox = (a: AndroidBounds, b: AndroidBounds) =>
  a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;

function dominantAxis(children: readonly AndroidTreeNode[]): "x" | "y" | null {
  if (children.length < 2) return null;
  const sequential = (axis: "x" | "y") => {
    const start = axis === "x" ? "left" : "top";
    const end = axis === "x" ? "right" : "bottom";
    const sorted = children.toSorted((a, b) => a.bounds[start] - b.bounds[start]);
    return sorted
      .slice(1)
      .filter((child, index) => child.bounds[start] >= sorted[index]!.bounds[end] - 0.5).length;
  };
  const stackedY = sequential("y");
  const stackedX = sequential("x");
  if (stackedX === 0 && stackedY === 0) return null;
  return stackedY >= stackedX ? "y" : "x";
}

/** M3 layout checks: sizes, offsets and gaps on the 4dp grid, and 48×48dp touch targets. */
export function auditComponentTree(tree: AndroidComponentTree): AndroidAuditIssue[] {
  const { densityDpi } = tree;
  const canvas: AndroidBounds = {
    left: 0,
    top: 0,
    right: tree.width,
    bottom: tree.height,
    width: tree.width,
    height: tree.height,
  };
  const byId = new Map(tree.nodes.map((node) => [node.id, node]));
  const offGrid = new Map<string, Array<{ measure: AndroidAuditMeasure; dp: number }>>();
  const flag = (nodeId: string, measure: AndroidAuditMeasure, px: number) => {
    if (px <= 0 || isOnDpGrid(px, densityDpi)) return;
    const measures = offGrid.get(nodeId) ?? [];
    measures.push({ measure, dp: pxToDp(px, densityDpi) });
    offGrid.set(nodeId, measures);
  };
  const auditChildren = (parent: AndroidBounds, children: readonly AndroidTreeNode[]) => {
    const visible = children.filter((child) => child.bounds.width > 0 && child.bounds.height > 0);
    for (const child of visible) {
      const { bounds } = child;
      if (bounds.width !== parent.width) flag(child.id, "width", bounds.width);
      if (bounds.height !== parent.height) flag(child.id, "height", bounds.height);
      flag(child.id, "left", bounds.left - parent.left);
      flag(child.id, "top", bounds.top - parent.top);
      flag(child.id, "right", parent.right - bounds.right);
      flag(child.id, "bottom", parent.bottom - bounds.bottom);
    }
    const axis = dominantAxis(visible);
    if (axis !== null) {
      const start = axis === "x" ? "left" : "top";
      const end = axis === "x" ? "right" : "bottom";
      const extent = axis === "x" ? "width" : "height";
      const stacked = visible
        .filter((child) => child.bounds[extent] !== parent[extent])
        .toSorted((a, b) => a.bounds[start] - b.bounds[start]);
      for (const [index, child] of stacked.slice(1).entries()) {
        flag(child.id, "gap", child.bounds[start] - stacked[index]!.bounds[end]);
      }
    }
    for (const child of visible) auditChildren(child.bounds, child.children);
  };
  auditChildren(canvas, tree.roots);

  const issues: AndroidAuditIssue[] = [];
  for (const node of tree.nodes) {
    const measures = offGrid.get(node.id);
    if (measures) issues.push({ kind: "off-grid", nodeId: node.id, measures });
    if (node.clickable === null) continue;
    const target = node.touchBounds ?? node.bounds;
    if (target.width <= 0 || target.height <= 0) continue;
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    // A clickable parent with the same box already reports this target.
    if (parent?.clickable && sameBox(parent.touchBounds ?? parent.bounds, target)) continue;
    const widthDp = pxToDp(target.width, densityDpi);
    const heightDp = pxToDp(target.height, densityDpi);
    const minimum = 48 - dpTolerance(densityDpi);
    if (widthDp >= minimum && heightDp >= minimum) continue;
    issues.push({
      kind: "hit-target",
      nodeId: node.id,
      widthDp,
      heightDp,
      heuristic: node.clickable === "heuristic",
    });
  }
  return issues;
}

/** The smallest node whose bounds hold the point; the deepest wins a tie. */
export function hitTestComponentTree(
  nodes: readonly AndroidTreeNode[],
  xPx: number,
  yPx: number,
): AndroidTreeNode | null {
  let best: AndroidTreeNode | null = null;
  let bestArea = Infinity;
  for (const node of nodes) {
    const { left, top, right, bottom, width, height } = node.bounds;
    if (xPx < left || xPx > right || yPx < top || yPx > bottom) continue;
    const area = width * height;
    if (area < bestArea || (area === bestArea && best !== null && node.depth >= best.depth)) {
      best = node;
      bestArea = area;
    }
  }
  return best;
}

/** At most `cap` nodes for the overlay: flagged ones first, then the rest in tree order. */
export function overlayNodes(
  tree: AndroidComponentTree,
  issues: readonly AndroidAuditIssue[],
  cap = 300,
): AndroidTreeNode[] {
  const flagged = new Set(issues.map((issue) => issue.nodeId));
  const visible = tree.nodes.filter((node) => node.bounds.width > 0 && node.bounds.height > 0);
  return [
    ...visible.filter((node) => flagged.has(node.id)),
    ...visible.filter((node) => !flagged.has(node.id)),
  ].slice(0, cap);
}
