import { describe, expect, it } from "vite-plus/test";

import {
  androidBackgroundImportSource,
  androidBackgroundPreviewUrl,
  androidDebugBackgroundPrompt,
} from "./androidDebugDrawables";

const ORIGIN = "https://box.tail1234.ts.net:3773";

const candidate = {
  url: "assets/hero_bg.webp",
  previewUrl: "/api/android-preview/handoff/files/tok123/paywall/assets/hero_bg.webp",
  fileName: "hero_bg.webp",
  suggestedName: "preview_handoff_hero_bg",
  kind: "css-bg" as const,
  reason: "CSS background-image",
  score: 105,
};

const item = {
  resourceName: "preview_handoff_hero_bg",
  fileName: "preview_handoff_hero_bg.webp",
  relativePath: "app/src/debug/res/drawable-nodpi/preview_handoff_hero_bg.webp",
  drawableRef: "R.drawable.preview_handoff_hero_bg",
  mimeType: "image/webp",
  sizeBytes: 48_213,
  width: 780,
  height: 1688,
};

describe("androidBackgroundPreviewUrl", () => {
  it("resolves a demo's relative file against the environment origin", () => {
    expect(androidBackgroundPreviewUrl(candidate.previewUrl, ORIGIN)).toBe(
      `${ORIGIN}/api/android-preview/handoff/files/tok123/paywall/assets/hero_bg.webp`,
    );
  });

  it("keeps a page's absolute image URL and rejects other schemes", () => {
    expect(androidBackgroundPreviewUrl("https://cdn.example.com/bg.png", ORIGIN)).toBe(
      "https://cdn.example.com/bg.png",
    );
    expect(androidBackgroundPreviewUrl("javascript:alert(1)", ORIGIN)).toBeNull();
  });
});

describe("androidBackgroundImportSource", () => {
  it("imports a demo candidate by its path inside the demo, a page candidate by URL", () => {
    expect(
      androidBackgroundImportSource({ kind: "demo", demoId: "paywall/index.html" }, candidate),
    ).toEqual({ kind: "demo", demoId: "paywall/index.html", relativePath: "assets/hero_bg.webp" });
    const remote = { ...candidate, url: "https://cdn.example.com/bg.png" };
    expect(
      androidBackgroundImportSource({ kind: "url", url: "https://example.com/" }, remote),
    ).toEqual({ kind: "url", url: "https://cdn.example.com/bg.png" });
  });
});

describe("androidDebugBackgroundPrompt", () => {
  it("names the drawable and preview, and keeps every reference out of src/main", () => {
    const prompt = androidDebugBackgroundPrompt({
      module: ":app",
      item,
      target: {
        methodFqn: "com.example.PaywallKt.PaywallPreview",
        sourcePath: "app/src/main/java/com/example/Paywall.kt",
        sourceLine: 42,
      },
    });
    expect(prompt).toContain("`R.drawable.preview_handoff_hero_bg`");
    expect(prompt).toContain(
      "app/src/debug/res/drawable-nodpi/preview_handoff_hero_bg.webp, 780×1688px",
    );
    expect(prompt).toContain("`com.example.PaywallKt.PaywallPreview`");
    expect(prompt).toContain("Preview source: app/src/main/java/com/example/Paywall.kt:42");
    expect(prompt).toContain("only from code under `src/debug/`");
    expect(prompt).toContain("Never reference it from `src/main/`");
    expect(prompt).toContain("painterResource(R.drawable.preview_handoff_hero_bg)");
  });

  it("falls back to the active preview when none is selected", () => {
    const { width: _width, height: _height, ...unsized } = item;
    const prompt = androidDebugBackgroundPrompt({ module: ":app", item: unsized, target: null });
    expect(prompt).toContain("the active @Preview");
    expect(prompt).not.toContain("Preview source:");
    expect(prompt).toContain("preview_handoff_hero_bg.webp) as the design background");
  });
});
