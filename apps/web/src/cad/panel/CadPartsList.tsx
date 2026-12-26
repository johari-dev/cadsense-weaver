import type { CadAssembly, CadAssemblyPiece, CadAssemblyStatus } from "@t3tools/contracts";

import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  BoxIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  EyeOffIcon,
  FolderIcon,
  Link2Icon,
  PlusIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  type Dispatch,
  memo,
  type SetStateAction,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { useSharedTooltip } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { IconButton } from "../edit/CadFeatureCard";
import { CAD_ADDED_CLASS } from "./surface";
import type { InUse } from "./followAgent";
import { type BoughtParts, boughtId } from "./boughtParts";
import { AddBoughtPart } from "./CadBoughtPart";
import { groupsAround, noteOf, type PieceNote, type RobotRow, robotRows } from "./robotRows";

export const PIECE_NOTES = {
  loading: msg("Loading"),
  failed: msg("Its shape could not be loaded."),
  "no-shape": msg("Onshape has no shape for it."),
  lost: msg(
    "Its part is gone from the Part Studio. Take it out of the assembly in Onshape, or bring the part back.",
  ),
  unreadable: msg("Onshape does not say enough to show it."),
  hidden: msg("Hidden in Onshape"),
  suppressed: msg("Switched off in Onshape"),
  unbuilt: msg(
    "Not drawn now. It is still being built, or your part does not make it any more. Then take it back.",
  ),
} satisfies Record<PieceNote, unknown>;
const WARNINGS: ReadonlySet<PieceNote> = new Set([
  "failed",
  "no-shape",
  "lost",
  "unreadable",
  "unbuilt",
]);
/** Deeper ones stay in line with it, or their names would have no room. */
const DEEPEST_INDENT = 6;

/**
 * The rows, and what the user opened and searched for. A hook of its own, as only then the compiler keeps
 * the rows for as long as these three are the same, and `PartRow` needs that.
 */
function useRows(assembly: CadAssembly, newPieces: ReadonlyArray<CadAssemblyPiece>) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState("");
  const rows = robotRows(assembly, opened, search);
  const newRows = robotRows({ pieces: newPieces }, opened, search);
  return { rows, newRows, setOpened, search, setSearch };
}

/** A click on the model, on a note about some parts, or on the new parts count in the header. */
export type ClickedPart = { readonly ids: ReadonlyArray<string> } | { readonly newParts: true };

/** What the assembly is made of, in Onshape's own groups. Beside the model, like the list of features. */
export function CadPartsList(props: {
  readonly className: string;
  readonly assembly: CadAssembly;
  /** Null for a moment after a sync, while the list is still the one before it. */
  readonly status: CadAssemblyStatus | null;
  readonly count: number | null;
  /** The parts that were put on it here, above the others. */
  readonly newPieces: ReadonlyArray<CadAssemblyPiece>;
  /** Those of them that cannot be shown now. */
  readonly unbuilt: ReadonlySet<string>;
  readonly newLabel: string;
  /** The parts that are lit up. */
  readonly selected: ReadonlyArray<string>;
  /** A new object for each request to reveal a row. */
  readonly clicked: ClickedPart | null;
  readonly onSelect: (partIds: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
  /** Null where parts cannot be placed. */
  readonly bought: BoughtParts | null;
  /** The ids of those that are on the robot, in Onshape or only here. Null when that is not known. */
  readonly boughtOnRobot: ReadonlySet<string> | null;
  readonly pickedBought: string | null;
  readonly onPickBought: (id: string) => void;
  /** Onshape has answered, and the user can have gone on to something else since the click. */
  readonly onLoadBought: (id: string, before: string | null) => void;
}) {
  const { assembly, status, count, clicked, newPieces, unbuilt, bought } = props;
  const gt = useGT();
  const { rows, newRows, setOpened, search, setSearch } = useRows(assembly, newPieces);
  const list = useRef<HTMLUListElement>(null);
  // A click on the model has to find its row, also in a closed group or one that a search hides.
  // After a sync the model can have a part before the list does. It is lit up only then, so this waits.
  const [shown, setShown] = useState<ClickedPart | null>(null);
  if (clicked !== null && clicked !== shown) {
    if ("newParts" in clicked) {
      setShown(clicked);
      setSearch("");
    } else if (clicked.ids.every((id) => props.selected.includes(id))) {
      setShown(clicked);
      const visible = new Set(
        [...newRows, ...rows].flatMap(({ isOpen, partIds }) => (isOpen === null ? partIds : [])),
      );
      if (!clicked.ids.every((id) => visible.has(id))) {
        // Also of those that are visible, which can be so only for the search.
        setOpened((opened) => new Set([...opened, ...clicked.ids.flatMap(groupsAround)]));
        setSearch("");
      }
    }
  }
  const showRow = useEffectEvent(() => {
    if (shown !== null && "newParts" in shown) {
      list.current?.querySelector<HTMLButtonElement>("[data-new-parts] button")?.focus();
      list.current?.scrollTo({ top: 0 });
      return;
    }
    const row = list.current?.querySelector('[aria-pressed="true"]');
    row?.scrollIntoView({ block: "nearest" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser scrolls, and only to a row that is there by now
  useEffect(() => {
    if (shown !== null) showRow();
  }, [shown]);

  const wanted = search.trim().toLowerCase();
  const boughtRows = (bought?.parts ?? []).filter(({ name }) =>
    name.toLowerCase().includes(wanted),
  );
  const lit = new Set(props.selected);
  // One of several alike lights up their row, and a group does only when all of it is lit.
  const isLit = ({ partIds, isOpen }: RobotRow) =>
    partIds.length > 0 &&
    (isOpen === null
      ? partIds.some((id) => lit.has(id))
      : partIds.length <= lit.size && partIds.every((id) => lit.has(id)));
  return (
    // It ends above whatever is at the bottom of the model, however tall that is.
    <section
      data-parts-list
      aria-label={gt`Parts`}
      data-cad-in-use={(search === "" ? undefined : "picked") satisfies InUse}
      className={cn(
        "pointer-events-auto flex min-h-0 max-h-[max(0px,min(100%-5.75rem,100%-var(--cad-notes,0px)-var(--cad-compass,0px)-0.5rem))] w-64 max-w-full flex-col overflow-y-auto overscroll-contain rounded-xl border bg-card/92 shadow-xl @max-2xl:z-10 @max-2xl:max-h-[max(0px,min(100%-8.25rem,100%-var(--cad-notes,0px)-var(--cad-compass,0px)-0.5rem))]",
        props.className,
      )}
    >
      <div className="flex items-center gap-1 border-b py-1.5 pr-2 pl-2.5">
        <h2 className="flex-1 font-medium">
          <T>Parts</T>
        </h2>
        <IconButton icon={XIcon} label={gt`Close`} onClick={props.onClose} />
      </div>
      <label className="flex items-center gap-1.5 border-b px-2.5 text-muted-foreground">
        <SearchIcon aria-hidden className="size-3.5 shrink-0" />
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            // The browser clears the search with it. In a narrow window it would close the whole panel too.
            if (event.key === "Escape" && search !== "") event.stopPropagation();
          }}
          placeholder={gt`Search`}
          aria-label={
            count === null
              ? gt`Search`
              : gt`${plural(
                  { count },
                  {
                    one: part`Search ${{ count }} part`,
                    other: part`Search ${{ count }} parts`,
                  },
                )}`
          }
          className="h-7 min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
        />
      </label>
      {bought === null ? null : (
        <AddBoughtPart bought={bought} picked={props.pickedBought} onLoaded={props.onLoadBought} />
      )}
      <ul ref={list} className="min-h-12 overflow-y-auto py-1">
        {newRows.length === 0 ? null : (
          <li data-new-parts className="mb-1 border-b pb-1">
            <ul aria-label={props.newLabel}>
              {newRows.map((row) => (
                <PartRow
                  key={row.id}
                  row={row}
                  isLit={isLit(row)}
                  isLinked={false}
                  newLabel={props.newLabel}
                  note={row.partIds.some((id) => unbuilt.has(id)) ? "unbuilt" : null}
                  isAllLit={lit.size === row.partIds.length && isLit(row)}
                  onSelect={props.onSelect}
                  setOpened={setOpened}
                />
              ))}
            </ul>
          </li>
        )}
        {boughtRows.length === 0 ? null : (
          <li className="mb-1 border-b pb-1">
            <h3 className="px-2.5 py-1 text-muted-foreground">
              <T>Bought parts</T>
            </h3>
            <ul>
              {boughtRows.map((part) => {
                const id = boughtId(part);
                return (
                  <li key={id}>
                    <button
                      type="button"
                      aria-pressed={props.pickedBought === id}
                      onClick={() => props.onPickBought(id)}
                      className={cn(
                        "flex min-h-6.5 w-full items-center gap-1.5 pr-2.5 pl-6.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        props.pickedBought === id ? "bg-accent" : "hover:bg-accent/50",
                      )}
                    >
                      <BoxIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">
                        {boughtRows.filter(({ name }) => name === part.name).length > 1
                          ? bought?.labelOf(part)
                          : part.name}
                      </span>
                      {props.boughtOnRobot === null || props.boughtOnRobot.has(id) ? null : (
                        <span className="shrink-0 text-warning-foreground">
                          <T>not placed</T>
                        </span>
                      )}
                      <Link2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="sr-only">
                        <T>From another document</T>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        )}
        {rows.map((row) => (
          <PartRow
            key={row.id}
            row={row}
            isLit={isLit(row)}
            isLinked={
              row.piece.shape !== null &&
              assembly.sources[row.piece.shape.source]?.versionId !== null
            }
            note={status === null ? null : noteOf(row.piece, status)}
            isAllLit={lit.size === row.partIds.length && isLit(row)}
            onSelect={props.onSelect}
            setOpened={setOpened}
          />
        ))}
        {rows.length === 0 &&
        newRows.length === 0 &&
        (search.trim() === "" || boughtRows.length === 0) ? (
          <li className="px-2.5 py-1.5 text-muted-foreground">
            {search.trim() === "" ? <T>This assembly is empty.</T> : <T>No part has this name.</T>}
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/** Everything it gets stays the same for a status that is about other parts, so it is not drawn again. */
const PartRow = memo(function PartRow(props: {
  readonly row: RobotRow;
  readonly isLit: boolean;
  /** Nothing else is lit up either, so another click turns it off. */
  readonly isAllLit: boolean;
  readonly isLinked: boolean;
  readonly newLabel?: string;
  readonly note: PieceNote | null;
  readonly onSelect: (partIds: ReadonlyArray<string>) => void;
  readonly setOpened: Dispatch<SetStateAction<ReadonlySet<string>>>;
}) {
  const { row, isLit, note } = props;
  const toggle = () =>
    props.setOpened((opened) => {
      const next = new Set(opened);
      if (!next.delete(row.id)) next.add(row.id);
      return next;
    });
  const gt = useGT();
  const m = useMessages();
  const { name, isOpen, partIds } = row;
  const isWarning = note !== null && WARNINGS.has(note);
  const Icon = props.newLabel ? PlusIcon : isOpen === null ? BoxIcon : FolderIcon;
  const tooltip = useSharedTooltip(
    { render: () => props.newLabel, contentKey: props.newLabel },
    props.newLabel !== undefined,
  );
  return (
    <li
      className={cn(
        "flex min-h-6.5 items-center pr-2.5",
        isLit ? "bg-primary/18" : "hover:bg-accent",
      )}
      style={{ paddingLeft: `${0.375 + Math.min(row.depth, DEEPEST_INDENT)}rem` }}
    >
      {isOpen === null ? (
        <span className="w-5 shrink-0" />
      ) : (
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={isOpen ? gt`Close ${{ name }}` : gt`Open ${{ name }}`}
          onClick={toggle}
          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <ChevronRightIcon aria-hidden className={cn("size-3.5", isOpen && "rotate-90")} />
        </button>
      )}
      <button
        type="button"
        {...(props.newLabel ? tooltip : null)}
        aria-description={props.newLabel}
        aria-pressed={isLit}
        disabled={partIds.length === 0}
        onClick={() => props.onSelect(props.isAllLit ? [] : row.partIds)}
        onDoubleClick={isOpen === null ? undefined : toggle}
        className={cn(
          "flex min-h-6.5 min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          note !== null && !isWarning && "text-muted-foreground",
          note === "suppressed" && "line-through",
        )}
      >
        <Icon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            props.newLabel ? CAD_ADDED_CLASS : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {note === null ? null : <span className="sr-only">{m(PIECE_NOTES[note])}</span>}
        {isWarning ? (
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        ) : note === "loading" ? (
          <CircleDashedIcon aria-hidden className="size-3 shrink-0" />
        ) : note === "hidden" ? (
          <EyeOffIcon aria-hidden className="size-3 shrink-0" />
        ) : null}
        {props.isLinked ? (
          <>
            <Link2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="sr-only">
              <T>From another document</T>
            </span>
          </>
        ) : null}
        {partIds.length > 1 || isOpen !== null ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">{partIds.length}</span>
        ) : null}
      </button>
    </li>
  );
});
