import { TRAFFIC_CAPTURE_PARTITION } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowLeftIcon,
  PanelsTopLeftIcon,
  RefreshCwIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { desktopTrafficCapture } from "../lib/desktopTrafficCapture";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { useNavigateToMainApp } from "./sidebar/mainAppLocation";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { SidebarInset } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

export function TrafficCapturePage() {
  const gt = useGT();
  const router = useRouter();
  const navigate = useNavigate();
  const goBack = useNavigateToMainApp();
  const request = desktopTrafficCapture();
  const [url, setUrl] = useState<string | null>();
  const [opening, setOpening] = useState(false);
  const title = gt`Traffic capture`;
  const error = gt`Could not open MITMScope. Check the service in Settings and retry.`;

  // Resolve a fresh address even on reload. The controller can restart on a different port.
  //
  // 控制服务重启后端口可能变化。进入页面和刷新时都向本机服务重新确认地址。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the local controller's current address.
  useEffect(() => {
    if (url !== undefined) return;
    let current = true;
    void request?.("console").then(
      (state) => {
        if (current) setUrl(state?.url ?? null);
      },
      () => {
        if (current) setUrl(null);
      },
    );
    return () => {
      current = false;
    };
  }, [request, url]);

  function refresh() {
    setUrl(undefined);
  }

  async function popOut() {
    setOpening(true);
    try {
      const state = await request?.("popout");
      if (!state?.url) {
        toastManager.add({ type: "error", title: error });
        return;
      }
      // Return to the workspace only after the second window is visible and the user is still here.
      //
      // 等独立窗口就绪再回到原工作页，避免加载失败或用户已切页时打断工作。
      if (router.state.location.pathname === "/traffic-capture") await goBack();
    } catch {
      toastManager.add({ type: "error", title: error });
    } finally {
      setOpening(false);
    }
  }

  function attach(element: HTMLElement | null) {
    if (!element) return;
    const fail = (event: Event) => {
      if ("isMainFrame" in event && !event.isMainFrame) return;
      if ("errorCode" in event && event.errorCode === -3) return;
      setUrl(null);
    };
    element.addEventListener("did-fail-load", fail);
    element.addEventListener("render-process-gone", fail);
    return () => {
      element.removeEventListener("did-fail-load", fail);
      element.removeEventListener("render-process-gone", fail);
    };
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("traffic-capture", 1)}
      className="h-dvh min-h-0 overflow-hidden"
    >
      <WorkspacePageHeader electron>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Back`}
            className="[-webkit-app-region:no-drag]"
            onClick={() => void goBack()}
          >
            <ArrowLeftIcon />
          </Button>
          <ActivityIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium">{title}</h1>
        </div>
        <div
          className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
          data-workspace-titlebar-controls
        >
          <SharedTooltipTrigger
            label={gt`Refresh`}
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Refresh`}
                disabled={url === undefined || opening}
                onClick={refresh}
              >
                <RefreshCwIcon />
              </Button>
            }
          />
          <SharedTooltipTrigger
            label={gt`Open settings`}
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Open settings`}
                onClick={() => void navigate({ to: "/settings/devices", hash: "traffic-capture" })}
              >
                <SettingsIcon />
              </Button>
            }
          />
          <Button
            variant="outline"
            size="sm"
            disabled={!url || opening}
            onClick={() => void popOut()}
          >
            <PanelsTopLeftIcon />
            {gt`Open in separate window`}
          </Button>
        </div>
      </WorkspacePageHeader>
      {url ? (
        <webview
          ref={attach}
          partition={TRAFFIC_CAPTURE_PARTITION}
          src={url}
          aria-label={title}
          className="min-h-0 w-full flex-1"
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
          {url === undefined ? (
            gt`Loading`
          ) : (
            <>
              <span role="alert">{error}</span>
              <Button size="sm" variant="outline" onClick={refresh}>{gt`Retry`}</Button>
            </>
          )}
        </div>
      )}
    </SidebarInset>
  );
}
