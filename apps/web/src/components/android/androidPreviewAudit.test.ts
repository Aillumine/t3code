import { describe, expect, it } from "vite-plus/test";

import {
  auditComponentTree,
  decodeComponentTree,
  formatDp,
  hitTestComponentTree,
  isOnDpGrid,
  pxToDp,
} from "./androidPreviewAudit";

const box = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
  width: right - left,
  height: bottom - top,
});

const treeOf = (densityDpi: number, width: number, height: number, components: unknown[]) => {
  const tree = decodeComponentTree({ width, height, densityDpi, components });
  if (tree === null) throw new Error("tree did not decode");
  return tree;
};

describe("androidPreviewAudit", () => {
  it.each([
    { densityDpi: 160, px: 16, dp: "16dp" },
    { densityDpi: 420, px: 42, dp: "16dp" },
    { densityDpi: 420, px: 17, dp: "6.5dp" },
    { densityDpi: 480, px: 144, dp: "48dp" },
    { densityDpi: 480, px: 13, dp: "4.3dp" },
  ])("converts $px px at $densityDpi dpi to $dp", ({ densityDpi, px, dp }) => {
    expect(formatDp(pxToDp(px, densityDpi))).toBe(dp);
  });

  it("accepts whole-pixel rounding on the 4dp grid but flags real misses", () => {
    // 4dp at 420dpi is 10.5px; the renderer draws 10 or 11.
    expect(isOnDpGrid(10, 420)).toBe(true);
    expect(isOnDpGrid(11, 420)).toBe(true);
    expect(isOnDpGrid(16, 420)).toBe(false);
    expect(isOnDpGrid(24, 480)).toBe(true);
    expect(isOnDpGrid(25, 480)).toBe(false);
    expect(isOnDpGrid(6, 160)).toBe(false);
  });

  it("flags off-grid sizes, offsets and sibling gaps, skipping fills and touching siblings", () => {
    const tree = treeOf(160, 360, 640, [
      {
        name: "Column",
        bounds: box(0, 0, 360, 640),
        children: [
          { name: "Text", bounds: box(16, 16, 344, 40) },
          { name: "Text", bounds: box(16, 46, 344, 70) },
          { name: "Text", bounds: box(16, 70, 344, 94) },
        ],
      },
    ]);
    const offGrid = auditComponentTree(tree).flatMap((issue) =>
      issue.kind === "off-grid" ? [issue] : [],
    );
    expect(offGrid).toEqual([
      {
        kind: "off-grid",
        nodeId: "0.1",
        measures: [
          { measure: "top", dp: 46 },
          { measure: "bottom", dp: 570 },
          { measure: "gap", dp: 6 },
        ],
      },
      {
        kind: "off-grid",
        nodeId: "0.2",
        measures: [
          { measure: "top", dp: 70 },
          { measure: "bottom", dp: 546 },
        ],
      },
    ]);
  });

  it("measures touch bounds before bounds and labels name-only targets as heuristic", () => {
    const tree = treeOf(420, 1080, 2400, [
      // 24dp icon with a 48dp touch target: passes.
      { name: "Icon", bounds: box(0, 0, 63, 63), touchBounds: box(-31, -31, 95, 95) },
      // 32dp clickable modifier with no touch bounds: fails.
      { name: "Box", bounds: box(0, 210, 84, 294), modifiers: [{ name: "clickable" }] },
      // A Button found by name only: fails, flagged as a guess.
      { name: "androidx.compose.material3.IconButton", bounds: box(0, 420, 105, 525) },
      { name: "Text", bounds: box(0, 630, 42, 672) },
    ]);
    const targets = auditComponentTree(tree).flatMap((issue) =>
      issue.kind === "hit-target" ? [issue] : [],
    );
    expect(targets).toEqual([
      { kind: "hit-target", nodeId: "1", widthDp: 32, heightDp: 32, heuristic: false },
      { kind: "hit-target", nodeId: "2", widthDp: 40, heightDp: 40, heuristic: true },
    ]);
  });

  it("hit-tests the smallest box under the point", () => {
    const tree = treeOf(160, 360, 640, [
      {
        name: "Surface",
        bounds: box(0, 0, 360, 640),
        children: [
          {
            name: "Row",
            bounds: box(16, 16, 344, 64),
            children: [{ name: "Icon", bounds: box(16, 16, 40, 40) }],
          },
        ],
      },
    ]);
    expect(hitTestComponentTree(tree.nodes, 20, 20)?.id).toBe("0.0.0");
    expect(hitTestComponentTree(tree.nodes, 100, 30)?.id).toBe("0.0");
    expect(hitTestComponentTree(tree.nodes, 100, 300)?.id).toBe("0");
    expect(hitTestComponentTree(tree.nodes, 400, 300)).toBeNull();
  });
});
