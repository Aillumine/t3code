import type { AndroidPreviewHandoff } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { GlobeIcon, LayoutTemplateIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { parseAndroidH5Url } from "./androidDebugDrawables";
import type { AndroidH5Source } from "./androidPreviewStore";
import type { AndroidLoad } from "./useAndroidPreviewData";

/** Picks the H5 page: a demo from the design handoff, or any http(s) URL. */
export function AndroidH5SourcePicker(props: {
  readonly source: AndroidH5Source | null;
  readonly title: string | null;
  readonly handoff: AndroidLoad<{ handoff: AndroidPreviewHandoff; origin: string }>;
  readonly onReloadHandoff: () => void;
  readonly onChange: (source: AndroidH5Source | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(props.source?.kind === "url" ? props.source.url : "");
  const [invalid, setInvalid] = useState(false);
  const choose = (source: AndroidH5Source | null) => {
    props.onChange(source);
    setOpen(false);
  };
  const submit = () => {
    const url = parseAndroidH5Url(draft);
    setInvalid(url === null);
    if (url !== null) choose({ kind: "url", url });
  };
  const { handoff } = props;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            className="min-w-0 max-w-56"
            aria-label={gt`Choose the H5 page`}
          />
        }
      >
        <GlobeIcon />
        <span className="min-w-0 truncate">{props.title ?? <T>Choose H5 page</T>}</span>
      </PopoverTrigger>
      <PopoverPopup align="start" width="md" padding="compact">
        <div className="flex flex-col gap-3">
          <section className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate font-medium text-xs">
                <T>Design handoff</T>
                {handoff.status === "ready" ? (
                  <span className="ms-1.5 font-mono font-normal text-muted-foreground">
                    {handoff.value.handoff.rootLabel}
                  </span>
                ) : null}
              </h3>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={props.onReloadHandoff}
                aria-label={gt`Reload handoff demos`}
              >
                <RefreshCwIcon />
              </Button>
            </div>
            {handoff.status === "ready" ? (
              handoff.value.handoff.demos.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  {handoff.value.handoff.available ? (
                    <T>No HTML demos in this folder yet.</T>
                  ) : (
                    <T>
                      Put H5 demos in <Var>{handoff.value.handoff.rootLabel}</Var> to compare them
                      here.
                    </T>
                  )}
                </p>
              ) : (
                <div className="flex max-h-48 flex-col overflow-y-auto">
                  {handoff.value.handoff.demos.map((demo) => (
                    <button
                      key={demo.id}
                      type="button"
                      onClick={() => choose({ kind: "demo", id: demo.id })}
                      className={cn(
                        "flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-accent/60",
                        props.source?.kind === "demo" && props.source.id === demo.id && "bg-accent",
                      )}
                    >
                      <LayoutTemplateIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate">{demo.title}</span>
                    </button>
                  ))}
                </div>
              )
            ) : handoff.status === "error" ? (
              <p className="text-destructive-foreground text-xs">{handoff.message}</p>
            ) : (
              <Spinner size="sm" tone="muted" />
            )}
          </section>
          <form
            className="flex flex-col gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <label htmlFor="android-h5-url" className="font-medium text-xs">
              <T>Page URL</T>
            </label>
            <div className="flex gap-1.5">
              <Input
                id="android-h5-url"
                size="sm"
                type="url"
                inputMode="url"
                placeholder="https://"
                value={draft}
                aria-invalid={invalid || undefined}
                onChange={(event) => {
                  setDraft(event.currentTarget.value);
                  setInvalid(false);
                }}
              />
              <Button type="submit" size="sm" variant="outline">
                <T>Show</T>
              </Button>
            </div>
            {invalid ? (
              <p className="text-destructive-foreground text-xs">
                <T>Enter a full http:// or https:// address.</T>
              </p>
            ) : null}
          </form>
          {props.source ? (
            <Button variant="ghost" size="xs" onClick={() => choose(null)}>
              <T>Clear H5 page</T>
            </Button>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
