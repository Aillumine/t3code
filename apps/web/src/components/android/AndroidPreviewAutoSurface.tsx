import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { fetchAndroidModules } from "./androidPreviewApi";

// One look per thread per session: a workspace rarely becomes an Android project mid-session.
const checkedThreadKeys = new Set<string>();

/**
 * Adds the Compose Preview tab, once, to a thread whose workspace has an Android module. It does
 * not open the panel or take focus, and a closed tab stays closed across reloads.
 */
export function AndroidPreviewAutoSurface(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const offered = useRightPanelStore(
    (store) =>
      selectThreadRightPanelState(store.byThreadKey, threadRef).proactiveAndroidPreviewOffered ===
      true,
  );
  const threadKey = scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the thread's environment once whether its workspace is an Android project before offering the tab
  useEffect(() => {
    if (offered || checkedThreadKeys.has(threadKey)) return;
    checkedThreadKeys.add(threadKey);
    void fetchAndroidModules(threadRef.environmentId, threadRef.threadId).then((result) => {
      if (result.ok && result.value.isAndroid) {
        useRightPanelStore.getState().offerAndroidPreview(threadRef);
      }
    });
  }, [offered, threadKey, threadRef]);
  return null;
}
