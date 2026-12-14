import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { AndroidPreviewEntry } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSearchInput,
  MenuTrigger,
} from "../ui/menu";

/** The function name, then the `@Preview(name = …)` when it has one. */
export function androidPreviewLabel(entry: AndroidPreviewEntry): string {
  const method = entry.methodFqn.split(".").at(-1) ?? entry.methodFqn;
  return entry.name && entry.name !== method ? `${method} · ${entry.name}` : method;
}

function PreviewItem(props: {
  readonly entry: AndroidPreviewEntry;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { entry } = props;
  return (
    <MenuItem onClick={props.onSelect} className="items-start">
      <CheckIcon className={props.selected ? "mt-0.5" : "invisible mt-0.5"} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{androidPreviewLabel(entry)}</span>
          {entry.changed ? (
            <Badge variant="info" size="sm">
              <T>Changed</T>
            </Badge>
          ) : null}
        </span>
        {entry.sourcePath ? (
          <span className="truncate font-mono text-2xs text-muted-foreground" dir="rtl">
            <bdi>
              {entry.sourcePath}
              {entry.sourceLine === undefined ? "" : `:${entry.sourceLine}`}
            </bdi>
          </span>
        ) : null}
      </span>
    </MenuItem>
  );
}

/** Searchable `@Preview` list: previews in files changed on this branch come first. */
export function AndroidPreviewPicker(props: {
  readonly previews: readonly AndroidPreviewEntry[];
  readonly selected: AndroidPreviewEntry | null;
  readonly onSelect: (entry: AndroidPreviewEntry) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? props.previews.filter((entry) =>
        [androidPreviewLabel(entry), entry.methodFqn, entry.sourcePath ?? ""].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      )
    : props.previews;
  const changed = matches.filter((entry) => entry.changed);
  const choose = (entry: AndroidPreviewEntry) => {
    setOpen(false);
    props.onSelect(entry);
  };
  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <Menu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
        <MenuTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              className="min-w-0 flex-1 basis-40 justify-between"
              aria-label={gt`Choose a preview`}
            />
          }
        >
          <span className="min-w-0 truncate">
            {props.selected ? androidPreviewLabel(props.selected) : <T>Choose a preview</T>}
          </span>
          {props.selected?.changed ? (
            <Badge variant="info" size="sm">
              <T>Changed</T>
            </Badge>
          ) : null}
          <ChevronsUpDownIcon className="ms-auto opacity-60" />
        </MenuTrigger>
        <MenuPopup align="start" className="w-[min(30rem,calc(100vw-2rem))]">
          <MenuSearchInput
            autoFocus
            render={<MenuPrimitive.Input />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Search previews`}
            aria-label={gt`Search previews`}
          />
          <MenuPrimitive.List>
            {changed.length > 0 ? (
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Changed files</T>
                </MenuGroupLabel>
                {changed.map((entry) => (
                  <PreviewItem
                    key={`changed:${entry.id}`}
                    entry={entry}
                    selected={entry.id === props.selected?.id}
                    onSelect={() => choose(entry)}
                  />
                ))}
              </MenuGroup>
            ) : null}
            {matches.length > 0 ? (
              <MenuGroup>
                <MenuGroupLabel>
                  <T>All previews</T>
                </MenuGroupLabel>
                {matches.map((entry) => (
                  <PreviewItem
                    key={`all:${entry.id}`}
                    entry={entry}
                    selected={entry.id === props.selected?.id}
                    onSelect={() => choose(entry)}
                  />
                ))}
              </MenuGroup>
            ) : (
              <MenuItem disabled>
                <T>No previews match.</T>
              </MenuItem>
            )}
          </MenuPrimitive.List>
        </MenuPopup>
      </Menu>
    </MenuPrimitive.FilterProvider>
  );
}
