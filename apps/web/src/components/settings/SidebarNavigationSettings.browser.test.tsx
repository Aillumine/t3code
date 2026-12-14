import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("keeps existing hidden links while toggling the Mac capture shortcut", async () => {
    using _cleanup = withCleanHiddenEntries();
    using _mac = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const bridge = window.desktopBridge;
    vi.stubGlobal("desktopBridge", { ...bridge, trafficCapture: vi.fn() });
    using _bridge = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(["issues"]));
    await using screen = await render(<SidebarNavigationSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Navigation entries: 3 of 4 on" }));
    const item = page.getByRole("menuitemcheckbox", { name: "Traffic capture" });
    await userEvent.click(item);
    await expect.element(item).toHaveAttribute("aria-checked", "false");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toEqual([
      "issues",
      "trafficCapture",
    ]);
    await userEvent.click(item);
    await expect.element(item).toHaveAttribute("aria-checked", "true");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toEqual(["issues"]);
    await userEvent.keyboard("{Escape}");
  });

  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 3 of 3 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Issues" });
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");
    await userEvent.click(issuesItem);
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 2 of 3 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 3 of 3 on" }))
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
