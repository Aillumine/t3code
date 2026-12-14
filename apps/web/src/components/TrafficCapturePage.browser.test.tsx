import type { DesktopTrafficCaptureAction } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../test/render";
import { startMainAppLocationTracking } from "./sidebar/mainAppLocation";
import { TrafficCapturePage } from "./TrafficCapturePage";

it("rediscovers a restarted console and keeps the page open until the separate window is ready", async () => {
  using _mac = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const ready = Promise.withResolvers<void>();
  let address = "http://127.0.0.1:18765";
  const trafficCapture = async (action: DesktopTrafficCaptureAction) => {
    if (action === "popout") await ready.promise;
    return { url: address };
  };
  vi.stubGlobal("desktopBridge", { ...window.desktopBridge, trafficCapture });
  using _bridge = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const thread = "/environment-one/thread-one";
  await using screen = await render(<TrafficCapturePage />, { router: thread });
  const router = screen.router!;
  using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
  await router.navigate({ href: "/traffic-capture" });
  await vi.waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe("/traffic-capture"));
  const guestUrl = () => screen.container.querySelector("webview")?.getAttribute("src");
  await vi.waitFor(() => expect(guestUrl()).toBe(address));
  address = "http://127.0.0.1:20123";
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await vi.waitFor(() => expect(guestUrl()).toBe(address));
  const popout = screen.getByRole("button", { name: "Open in separate window" });
  await userEvent.click(popout);
  await expect.element(popout).toBeDisabled();
  expect(router.state.location.pathname).toBe("/traffic-capture");
  ready.resolve();
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(thread));
});
