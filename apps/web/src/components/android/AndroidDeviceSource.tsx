import { useAtomValue } from "@effect/atom-react";
import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { DeviceSummary, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useDeviceState } from "~/state/device";
import { deviceStreamScreenAtom } from "../device/deviceStreamScreen";
import { DeviceStreamView } from "../device/DeviceStreamView";
import { AndroidIcon } from "../Icons";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { AndroidPhoneFrame, H5_VIEWPORT } from "./AndroidCompareStage";
import { useAndroidPreviewStore } from "./androidPreviewStore";

// Most Android phones are 9:20 portrait; used until the stream reports its screen.
const FALLBACK_PORTRAIT_ASPECT = 9 / 20;

const deviceKey = (device: DeviceSummary) => `${device.hostId}\u0000${device.id}`;

function portraitAspect(screen: DeviceScreenSize | null): number {
  if (screen === null || screen.width <= 0 || screen.height <= 0) return FALLBACK_PORTRAIT_ASPECT;
  return Math.min(screen.width, screen.height) / Math.max(screen.width, screen.height);
}

/** Booted Android devices on the environment, and the one this workspace compares against. */
function useAndroidCompareDevice(environmentId: EnvironmentId, workspaceKey: string) {
  const deviceState = useDeviceState(environmentId);
  const saved = useAndroidPreviewStore((store) => store.deviceByWorkspace[workspaceKey]);
  const devices = deviceState.state.devices.filter(
    (device) => device.platform === "android" && device.booted,
  );
  const selected =
    devices.find((device) => device.hostId === saved?.hostId && device.id === saved.deviceId) ??
    devices[0] ??
    null;
  return { deviceState, devices, selected };
}

/** Picks among several running Android devices; renders nothing for one or none. */
export function AndroidDevicePicker(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceKey: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { devices, selected } = useAndroidCompareDevice(props.environmentId, props.workspaceKey);
  if (devices.length < 2 || selected === null) return null;
  return (
    <Select
      value={deviceKey(selected)}
      disabled={props.disabled}
      onValueChange={(value) => {
        const next = devices.find((device) => deviceKey(device) === value);
        if (next) {
          useAndroidPreviewStore
            .getState()
            .setDevice(props.workspaceKey, { hostId: next.hostId, deviceId: next.id });
        }
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0 max-w-44" aria-label={gt`Android device`}>
        <SelectValue>{selected.name}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {devices.map((device) => (
          <SelectItem key={deviceKey(device)} value={deviceKey(device)}>
            {device.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/**
 * A running Android device streamed opposite the H5 page, in a phone frame as tall as the H5
 * phone. The stream runs only while `visible`.
 */
export function AndroidDeviceSource(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceKey: string;
  readonly zoom: number;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props.threadRef;
  const { deviceState, selected } = useAndroidCompareDevice(environmentId, props.workspaceKey);
  const viewId = `android-compare\u0000${props.workspaceKey}\u0000${selected === null ? "" : deviceKey(selected)}`;
  const screen = useAtomValue(deviceStreamScreenAtom(viewId));

  if (selected === null) {
    return (
      <AndroidPhoneFrame size={H5_VIEWPORT} zoom={props.zoom} label={<T>Android</T>}>
        <div
          className="absolute top-0 left-0 flex origin-top-left items-center justify-center bg-background p-6"
          style={{
            width: H5_VIEWPORT.widthDp,
            height: H5_VIEWPORT.heightDp,
            transform: `scale(${props.zoom})`,
          }}
        >
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {deviceState.loaded || deviceState.error !== null ? (
                  <AndroidIcon />
                ) : (
                  <Spinner size="md" tone="muted" />
                )}
              </EmptyMedia>
              <EmptyTitle>
                {deviceState.loaded || deviceState.error !== null ? (
                  <T>No running Android device</T>
                ) : (
                  <T>Looking for devices</T>
                )}
              </EmptyTitle>
              <EmptyDescription>
                {deviceState.error ?? (
                  <T>Start an emulator or connect a phone in the Device tab.</T>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="outline"
                size="sm"
                onClick={() => useRightPanelStore.getState().open(props.threadRef, "device")}
              >
                <T>Open Device tab</T>
              </Button>
            </EmptyContent>
          </Empty>
        </div>
      </AndroidPhoneFrame>
    );
  }

  const host = deviceState.state.hosts.find((entry) => entry.id === selected.hostId);
  const size = {
    widthDp: H5_VIEWPORT.heightDp * portraitAspect(screen),
    heightDp: H5_VIEWPORT.heightDp,
  };
  return (
    <AndroidPhoneFrame
      size={size}
      zoom={props.zoom}
      label={
        <T>
          Android · <Var>{selected.name}</Var>
        </T>
      }
    >
      <DeviceStreamView
        key={viewId}
        environmentId={environmentId}
        platform="android"
        deviceId={selected.id}
        hostId={selected.hostId}
        deviceName={selected.name}
        deviceDescription={`${host?.label ?? gt`Device host`} · ${selected.version}`}
        visible={props.visible}
        viewId={viewId}
        serveSimOnly={host?.kind === "simlock"}
      />
    </AndroidPhoneFrame>
  );
}
