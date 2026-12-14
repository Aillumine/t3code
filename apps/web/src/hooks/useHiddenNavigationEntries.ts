import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { desktopTrafficCapture } from "../lib/desktopTrafficCapture";
import { useLocalStorage } from "./useLocalStorage";

// Keep the original mobile and web links. Only Mac desktops can open the local console.
//
// 沿用原有导航项和存储键。只有支持本机控制台的 Mac 桌面端增加抓包入口。
const DESKTOP_ENTRIES = [...OPTIONAL_NAVIGATION_ENTRIES, "trafficCapture"] as const;
const HiddenNavigationEntries = Schema.Array(Schema.Literals(DESKTOP_ENTRIES));

export function availableNavigationEntries() {
  return desktopTrafficCapture() ? DESKTOP_ENTRIES : OPTIONAL_NAVIGATION_ENTRIES;
}

const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
}
