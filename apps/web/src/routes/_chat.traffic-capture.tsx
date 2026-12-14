import { createFileRoute, redirect } from "@tanstack/react-router";

import { TrafficCapturePage } from "../components/TrafficCapturePage";
import { desktopTrafficCapture } from "../lib/desktopTrafficCapture";

export const Route = createFileRoute("/_chat/traffic-capture")({
  beforeLoad: () => {
    if (!desktopTrafficCapture()) throw redirect({ to: "/" });
  },
  component: TrafficCapturePage,
});
