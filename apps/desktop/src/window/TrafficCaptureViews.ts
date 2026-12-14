import { TRAFFIC_CAPTURE_PARTITION } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";

class TrafficCaptureLoadError extends Schema.TaggedError<TrafficCaptureLoadError>()(
  "TrafficCaptureLoadError",
  { cause: Schema.Defect() },
) {}

const preferences = {
  partition: TRAFFIC_CAPTURE_PARTITION,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  webSecurity: true,
} satisfies Electron.WebPreferences;

function bindConsole(contents: Electron.WebContents, origin: string) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const keepLocal = (event: Electron.Event, url: string) => {
    if (!url.startsWith(origin + "/")) event.preventDefault();
  };
  contents.on("will-navigate", keepLocal);
  contents.on("will-redirect", keepLocal);
}

export const make = Effect.gen(function* () {
  const windows = yield* ElectronWindow.ElectronWindow;
  const mutex = yield* Semaphore.make(1);
  let address: string | undefined;
  let session: Electron.Session | undefined;
  let popout: Electron.BrowserWindow | undefined;

  // Share a temporary partition between the two console views, separate from agent browser tabs.
  //
  // 两个抓包视图共用临时会话，与普通浏览标签隔离。仅允许加载本机助手确认的控制台地址。
  const prepare = Effect.fn("desktop.trafficCapture.prepare")(function* (
    url: string,
    detached: boolean,
  ) {
    if (!session) {
      session = Electron.session.fromPartition(TRAFFIC_CAPTURE_PARTITION);
      session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
      session.setPermissionCheckHandler(() => false);
    }
    address = url;
    if (!detached) return;
    if (popout && !popout.isDestroyed()) {
      if (popout.webContents.getURL().startsWith(url + "/")) {
        return yield* windows.reveal(popout);
      }
      popout.destroy();
    }

    const window = yield* windows.create(
      {
        width: 1160,
        height: 800,
        minWidth: 560,
        minHeight: 400,
        show: false,
        title: "MITMScope",
        webPreferences: preferences,
      },
      { auxiliary: true },
    );
    popout = window;
    window.once("closed", () => {
      if (popout === window) popout = undefined;
    });
    bindConsole(window.webContents, url);
    yield* Effect.tryPromise({
      try: () => window.loadURL(url),
      catch: (cause) => new TrafficCaptureLoadError({ cause }),
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (!window.isDestroyed()) window.destroy();
        }),
      ),
    );
    if (!window.isDestroyed()) yield* windows.reveal(window);
  }, mutex.withPermits(1));

  return {
    prepare,
    allowGuest(src: string | undefined, guest: Electron.WebPreferences) {
      if (!address || (src !== address && src !== address + "/")) return false;
      // The console is not an app renderer or preview. Neither preload belongs in this guest.
      //
      // 控制台只需加载独立网页，不能继承桌面桥接或预览页的预加载脚本。
      delete guest.preload;
      Object.assign(guest, preferences);
      return true;
    },
    attachGuest(contents: Electron.WebContents) {
      if (!session || !address || contents.session !== session) return false;
      bindConsole(contents, address);
      return true;
    },
  };
});

export type TrafficCaptureViews = Effect.Success<typeof make>;
