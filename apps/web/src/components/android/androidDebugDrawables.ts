import type {
  AndroidPreviewDebugBackground,
  AndroidPreviewExtractBackgroundsRequest,
  AndroidPreviewExtractedBackgrounds,
  AndroidPreviewImportDebugBackgroundRequest,
} from "@t3tools/contracts";

export type AndroidBackgroundCandidate = AndroidPreviewExtractedBackgrounds["candidates"][number];

/** The preview an imported background should be wired into, when one is selected. */
export interface AndroidDebugBackgroundTarget {
  readonly methodFqn: string;
  readonly sourcePath: string | undefined;
  readonly sourceLine: number | undefined;
}

/** An absolute `http(s)` URL, or null. */
export function parseAndroidH5Url(text: string): string | null {
  const trimmed = text.trim();
  if (!URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
}

/** A candidate's thumbnail: demo files come back relative to the environment, pages absolute. */
export function androidBackgroundPreviewUrl(previewUrl: string, origin: string): string | null {
  if (!URL.canParse(previewUrl, origin)) return null;
  const url = new URL(previewUrl, origin);
  return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
}

/** A demo's candidates are paths inside that demo; a page's are absolute URLs. */
export function androidBackgroundImportSource(
  scanned: AndroidPreviewExtractBackgroundsRequest,
  candidate: AndroidBackgroundCandidate,
): AndroidPreviewImportDebugBackgroundRequest["source"] {
  return scanned.kind === "demo"
    ? { kind: "demo", demoId: scanned.demoId, relativePath: candidate.url }
    : { kind: "url", url: candidate.url };
}

export const androidDrawableSnippet = (resourceName: string) =>
  `painterResource(R.drawable.${resourceName})`;

export const androidDrawableSize = (item: AndroidPreviewDebugBackground) =>
  item.width === undefined || item.height === undefined ? null : `${item.width}×${item.height}`;

/**
 * A concise English request to wire a debug-only drawable into a preview. Debug resources do not
 * exist in release builds, so the agent must keep every reference inside `src/debug/`.
 */
export function androidDebugBackgroundPrompt(input: {
  readonly module: string;
  readonly item: AndroidPreviewDebugBackground;
  readonly target: AndroidDebugBackgroundTarget | null;
}): string {
  const { item, target } = input;
  const size = androidDrawableSize(item);
  const preview = target
    ? `the Jetpack Compose preview \`${target.methodFqn}\``
    : "the active @Preview";
  const lines = [
    `Use the debug-only drawable \`${item.drawableRef}\` (${item.relativePath}${size ? `, ${size}px` : ""}) as the design background of ${preview} in Gradle module \`${input.module}\`.`,
  ];
  if (target?.sourcePath) {
    lines.push(
      `Preview source: ${target.sourcePath}${target.sourceLine === undefined ? "" : `:${target.sourceLine}`}`,
    );
  }
  lines.push(
    "",
    "- The image only exists in the `debug` source set, so release builds never contain it.",
    `- Reference \`${item.drawableRef}\` only from code under \`src/debug/\`, e.g. a debug-only @Preview or preview helper that draws \`${androidDrawableSnippet(item.resourceName)}\` behind the previewed composable.`,
    "- Never reference it from `src/main/`: the release build would fail to compile, and release must stay unchanged with zero added bytes.",
    "- If the @Preview lives in `src/main/`, add a debug-only preview in `src/debug/` that wraps the same composable instead of editing the main preview.",
  );
  return lines.join("\n");
}
