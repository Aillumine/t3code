import { DesktopTrafficCaptureAction, DesktopTrafficCaptureStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { runHelper } from "../../app/DesktopTrafficCapture.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const trafficCapture = makeIpcMethod({
  channel: IpcChannels.TRAFFIC_CAPTURE_CHANNEL,
  payload: DesktopTrafficCaptureAction,
  result: Schema.NullOr(DesktopTrafficCaptureStateSchema),
  handler: Effect.fn("desktop.ipc.trafficCapture")(function* (action) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return null;
    const home = environment.homeDirectory;
    // Resolve both views against the live controller. The renderer never supplies a URL.
    //
    // 内嵌页面和独立窗口都重新获取当前控制台地址，避免沿用设置页缓存的旧端口。
    if (action === "console" || action === "popout") {
      const state = yield* runHelper(home, "console");
      if (state?.url) {
        const window = yield* DesktopWindow.DesktopWindow;
        yield* window.prepareTrafficCapture(state.url, action === "popout");
      }
      return state;
    }
    if (action !== "directory") return yield* runHelper(home, action);
    // The renderer can request a native picker but cannot supply an arbitrary write destination.
    //
    // 数据库目录只能由本机系统选择器指定，渲染进程不能直接传入写入路径。
    const dialog = yield* ElectronDialog.ElectronDialog;
    const windows = yield* ElectronWindow.ElectronWindow;
    const selected = yield* dialog.pickFolder({
      owner: yield* windows.focusedMainOrFirst,
      defaultPath: Option.none(),
    });
    return yield* Option.isSome(selected)
      ? runHelper(home, "directory", selected.value)
      : runHelper(home, "status");
  }),
});
