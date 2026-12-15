import "~/index.css";
import type { DesktopTrafficCaptureAction, DesktopTrafficCaptureState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CaptureControls } from "./TrafficCaptureSettings";

it("keeps a pending folder separate from the active service until the user applies the switch", async () => {
  const initial = {
    autoStart: true,
    customDirectory: false,
    running: true,
    activeDirectory: "/old",
    directory: "/old",
    url: "http://127.0.0.1:18765",
  };
  let state: DesktopTrafficCaptureState = initial;
  const request = async (action: DesktopTrafficCaptureAction) => {
    if (action === "directory") state = { ...state, directory: "/new", customDirectory: true };
    if (action === "disable") state = { ...state, autoStart: false };
    if (action === "apply") state = { ...state, activeDirectory: "/new" };
    return state;
  };
  await using screen = await render(<CaptureControls request={request} />);
  const button = (name: string) => screen.getByRole("button", { name });
  const sidebar = screen.getByRole("switch", { name: "Show traffic capture in the sidebar" });
  await userEvent.click(sidebar);
  await expect.element(sidebar).not.toBeChecked();
  await userEvent.click(sidebar);
  await expect.element(sidebar).toBeChecked();
  await userEvent.click(button("Choose folder"));
  await expect.element(screen.getByText("/new")).toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Currently using /old");
  await userEvent.click(screen.getByRole("switch", { name: "Start capture when T3 Code opens" }));
  await expect
    .element(screen.getByRole("switch", { name: "Start capture when T3 Code opens" }))
    .not.toBeChecked();
  await expect.element(screen.getByText("Running")).toBeVisible();
  await userEvent.click(button("Restart and apply"));
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  await expect.element(screen.getByText("/new")).toBeVisible();
  state = { ...state, error: "timeout", running: false };
  await userEvent.click(button("Refresh"));
  await expect
    .element(screen.getByText("MITMScope timed out. Refresh to check the service."))
    .toBeVisible();
  state = initial;
  await userEvent.click(button("Refresh"));
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});
