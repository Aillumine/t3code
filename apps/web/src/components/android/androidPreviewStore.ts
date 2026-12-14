import type { AndroidPreviewRenderResult } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

export type AndroidPreviewViewMode = "compose" | "side-by-side" | "overlay";

export type AndroidH5Source =
  | { readonly kind: "demo"; readonly id: string }
  | { readonly kind: "url"; readonly url: string };

/** What sits opposite the H5 page in side-by-side mode. */
export type AndroidCompareRightSource = "compose" | "device";

export interface AndroidCompareDevice {
  readonly hostId: string;
  readonly deviceId: string;
}

interface AndroidPreviewStoreState {
  /** Keyed by workspace. */
  moduleByWorkspace: Record<string, string>;
  /** Keyed by workspace and module. */
  previewByModule: Record<string, string>;
  h5SourceByWorkspace: Record<string, AndroidH5Source>;
  rightSourceByWorkspace: Record<string, AndroidCompareRightSource>;
  deviceByWorkspace: Record<string, AndroidCompareDevice>;
  viewMode: AndroidPreviewViewMode;
  overlayOpacity: number;
  /** Session only: the last finished render per workspace, module and preview. */
  renders: Record<string, AndroidPreviewRenderResult>;
  setModule: (workspaceKey: string, module: string) => void;
  setPreview: (moduleKey: string, methodFqn: string) => void;
  setH5Source: (workspaceKey: string, source: AndroidH5Source | null) => void;
  setRightSource: (workspaceKey: string, source: AndroidCompareRightSource) => void;
  setDevice: (workspaceKey: string, device: AndroidCompareDevice) => void;
  setViewMode: (viewMode: AndroidPreviewViewMode) => void;
  setOverlayOpacity: (opacity: number) => void;
  rememberRender: (renderKey: string, result: AndroidPreviewRenderResult) => void;
}

const MAX_REMEMBERED_RENDERS = 24;

export const useAndroidPreviewStore = create<AndroidPreviewStoreState>()(
  persist(
    (set) => ({
      moduleByWorkspace: {},
      previewByModule: {},
      h5SourceByWorkspace: {},
      rightSourceByWorkspace: {},
      deviceByWorkspace: {},
      viewMode: "compose",
      overlayOpacity: 50,
      renders: {},
      setModule: (workspaceKey, module) =>
        set((state) => ({
          moduleByWorkspace: { ...state.moduleByWorkspace, [workspaceKey]: module },
        })),
      setPreview: (moduleKey, methodFqn) =>
        set((state) => ({ previewByModule: { ...state.previewByModule, [moduleKey]: methodFqn } })),
      setH5Source: (workspaceKey, source) =>
        set((state) => {
          const { [workspaceKey]: _previous, ...rest } = state.h5SourceByWorkspace;
          return {
            h5SourceByWorkspace: source === null ? rest : { ...rest, [workspaceKey]: source },
          };
        }),
      setRightSource: (workspaceKey, source) =>
        set((state) => ({
          rightSourceByWorkspace: { ...state.rightSourceByWorkspace, [workspaceKey]: source },
        })),
      setDevice: (workspaceKey, device) =>
        set((state) => ({
          deviceByWorkspace: { ...state.deviceByWorkspace, [workspaceKey]: device },
        })),
      setViewMode: (viewMode) => set({ viewMode }),
      setOverlayOpacity: (overlayOpacity) =>
        set({ overlayOpacity: Math.min(100, Math.max(0, Math.round(overlayOpacity))) }),
      rememberRender: (renderKey, result) =>
        set((state) => {
          const { [renderKey]: _previous, ...rest } = state.renders;
          const kept = Object.entries(rest).slice(-(MAX_REMEMBERED_RENDERS - 1));
          return { renders: { ...Object.fromEntries(kept), [renderKey]: result } };
        }),
    }),
    {
      name: "t3code:android-preview:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({
        moduleByWorkspace,
        previewByModule,
        h5SourceByWorkspace,
        rightSourceByWorkspace,
        deviceByWorkspace,
        viewMode,
        overlayOpacity,
      }) => ({
        moduleByWorkspace,
        previewByModule,
        h5SourceByWorkspace,
        rightSourceByWorkspace,
        deviceByWorkspace,
        viewMode,
        overlayOpacity,
      }),
    },
  ),
);
