import type {
  DesktopBridge,
  DesktopTrafficCaptureAction,
  DesktopTrafficCaptureState,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { desktopTrafficCapture } from "~/lib/desktopTrafficCapture";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const serviceName = "MITMScope";

export function TrafficCaptureSettings() {
  const request = desktopTrafficCapture();
  if (!request) return null;
  return <CaptureControls request={request} />;
}

export function CaptureControls({
  request,
}: {
  request: NonNullable<DesktopBridge["trafficCapture"]>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [state, setState] = useState<DesktopTrafficCaptureState | null>(null);
  const [pending, setPending] = useState(true);
  const [failed, setFailed] = useState(false);

  // Read the local controller on mount. Discard responses from a previous settings page.
  //
  // 抓包服务独立于 T3 运行。进入设置时读取本机状态，忽略已关闭页面的响应。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Query the native helper on mount.
  useEffect(() => {
    let active = true;
    void request("status").then(
      (current) => {
        if (active) {
          setState(current);
          setPending(false);
        }
      },
      () => {
        if (active) {
          setFailed(true);
          setPending(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [request]);

  async function update(action: DesktopTrafficCaptureAction) {
    setPending(true);
    setFailed(false);
    try {
      const next = await request(action);
      setState(next);
      if (action === "start" && !next?.running && !next?.error) setFailed(true);
    } catch {
      setFailed(true);
    }
    setPending(false);
  }

  // Both settings surfaces use the sidebar preference, independent of proxy startup.
  //
  // 两处设置共用侧边栏偏好，隐藏入口不会关闭抓包或自动启动。
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const sidebarLabel = gt`Show traffic capture in the sidebar`;
  const error = failed
    ? gt`Could not update MITMScope. Check the service and folder permissions.`
    : state?.error === "timeout"
      ? gt`MITMScope timed out. Refresh to check the service.`
      : state?.error === "manual"
        ? gt`Restart MITMScope from its original client to apply this folder.`
        : state?.error === "start"
          ? gt`Capture failed to start. Check the proxy port and control log.`
          : state?.error === "unavailable"
            ? gt`Cannot reach MITMScope. Check the helper and control log.`
            : null;
  const switching = state?.activeDirectory && state.activeDirectory !== state.directory;
  const autoStartLabel = gt`Start capture when T3 Code opens`;
  const navigate = useNavigate();
  return (
    <SettingsSection {...searchableSetting("traffic-capture")}>
      <SettingsRow
        devicePreference
        title={serviceName}
        description={
          error ? (
            <span role="alert">{error}</span>
          ) : state ? (
            state.running ? (
              gt`Running`
            ) : (
              gt`Stopped`
            )
          ) : pending ? (
            gt`Loading`
          ) : (
            gt`Link the MITMScope helper at ~/.local/bin/t3-mitmscope on this Mac.`
          )
        }
        control={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void update("status")}
            >{gt`Refresh`}</Button>
            {state && !state.running && !switching && (
              <Button
                size="sm"
                disabled={pending}
                onClick={() => void update("start")}
              >{gt`Start`}</Button>
            )}
            {state && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void navigate({ to: "/traffic-capture" })}
              >{gt`Open console`}</Button>
            )}
          </div>
        }
      />
      <SettingsRow
        devicePreference
        title={sidebarLabel}
        description={gt`Use the waveform icon at the bottom of the sidebar or press ⌥⌘T.`}
        control={
          <Switch
            aria-label={sidebarLabel}
            checked={!hidden.includes("trafficCapture")}
            onCheckedChange={(checked) =>
              setHidden((current) =>
                checked
                  ? current.filter((entry) => entry !== "trafficCapture")
                  : [...current, "trafficCapture"],
              )
            }
          />
        }
      />
      {state && (
        <>
          <SettingsRow
            devicePreference
            title={autoStartLabel}
            description={gt`This Mac only. Turning this off leaves the current service running. Proxy settings stay unchanged.`}
            control={
              <Switch
                checked={state.autoStart}
                disabled={pending}
                aria-label={autoStartLabel}
                onCheckedChange={(checked) => void update(checked ? "enable" : "disable")}
              />
            }
          />
          <SettingsRow
            devicePreference
            title={gt`Database folder`}
            description={
              <span className="flex min-w-0 flex-col gap-1">
                <span className="font-mono text-foreground break-all">{state.directory}</span>
                {switching && (
                  <>
                    <span
                      role="status"
                      className="break-all"
                    >{gt`Currently using ${state.activeDirectory}`}</span>
                    <span>{gt`Restarting briefly interrupts shared capture. Refresh open consoles afterward.`}</span>
                  </>
                )}
                <span>{gt`The new folder takes effect when the MITMScope control service restarts. Existing data stays in place.`}</span>
              </span>
            }
            control={
              <div className="flex flex-wrap gap-2">
                {switching && (
                  <Button
                    size="sm"
                    disabled={pending}
                    onClick={() => void update("apply")}
                  >{gt`Restart and apply`}</Button>
                )}
                {state.customDirectory && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void update("reset")}
                  >{gt`Reset`}</Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void update("directory")}
                >{gt`Choose folder`}</Button>
              </div>
            }
          />
        </>
      )}
    </SettingsSection>
  );
}
