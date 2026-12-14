import { isMacPlatform } from "@t3tools/shared/keybindings";

export function desktopTrafficCapture() {
  return typeof window !== "undefined" && isMacPlatform(window.navigator.platform)
    ? window.desktopBridge?.trafficCapture
    : undefined;
}
