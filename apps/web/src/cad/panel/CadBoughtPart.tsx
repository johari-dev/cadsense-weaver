import type { CadBoughtPart, ScopedThreadRef } from "@t3tools/contracts";

import { T, useGT, useMessages } from "gt-react";
import { MinusIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { type BoughtParts, boughtId } from "./boughtParts";
import { AskAgent } from "./CadBatchCard";
import { cadFailureText } from "./cadErrorText";
import { CadLinkField } from "./CadLinkField";
import type { InUse } from "./followAgent";
import { CAD_SURFACE_CLASS } from "./surface";

/** Where the user loads a part of another document, above the list. Nobody else can. */
export function AddBoughtPart(props: {
  readonly bought: BoughtParts;
  /** The one that is picked in the list. */
  readonly picked: string | null;
  /** With the one that was picked at the click. */
  readonly onLoaded: (id: string, before: string | null) => void;
}) {
  const { bought, onLoaded } = props;
  const { choice, failure, isLoading } = bought;
  const gt = useGT();
  const messages = useMessages();
  const [url, setUrl] = useState("");
  // A pending link keeps the panel here when an agent edits the part. Keep that work in sight.
  const inUse = url !== "" || isLoading || choice !== null;
  const [expanded, setExpanded] = useState(inUse || failure !== null);
  const [titleId, errorId, formId] = [useId(), useId(), useId()];
  const load = async (link: string, partId?: CadBoughtPart["partId"]) => {
    const before = props.picked;
    const part = await bought.load(link, partId);
    if (part === null) return;
    setUrl("");
    onLoaded(boughtId(part), before);
  };
  return (
    <div className="max-h-52 shrink-0 overflow-y-auto overscroll-contain border-b px-1 py-0.5">
      <Button
        id={titleId}
        variant="ghost-muted"
        size="xs"
        className="min-h-8 w-full justify-start pointer-coarse:min-h-11"
        aria-expanded={expanded}
        aria-controls={formId}
        disabled={inUse || failure !== null}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <MinusIcon aria-hidden /> : <PlusIcon aria-hidden />}
        <T>Add a bought part</T>
      </Button>
      <form
        id={formId}
        aria-labelledby={titleId}
        data-cad-in-use={(inUse ? "tool" : undefined) satisfies InUse}
        className={cn("flex flex-col gap-1.5 px-1.5 pb-1.5", !expanded && "hidden")}
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim() !== "" && !isLoading) void load(url.trim());
        }}
      >
        <div className="flex items-center gap-1.5">
          <CadLinkField
            url={url}
            onChange={(next) => {
              setUrl(next);
              if (choice !== null || failure !== null) bought.startOver();
            }}
            readOnly={isLoading}
            errorId={failure === null ? null : errorId}
            label={gt`Link of a bought part`}
            placeholder={gt`Paste an Onshape link`}
          />
          <Button type="submit" size="xs" disabled={isLoading || url.trim() === ""}>
            {isLoading ? <T>Loading</T> : <T>Load</T>}
          </Button>
        </div>
        {failure === null ? null : (
          <p id={errorId} role="alert" className="text-destructive-foreground">
            {cadFailureText(failure, messages)}
          </p>
        )}
        {choice === null ? null : (
          <div className="flex min-h-0 flex-col gap-1">
            <p role="status">
              {gt`There are several parts in version ${{ version: choice.version }}. Which one?`}
            </p>
            <ul className="max-h-40 overflow-y-auto overscroll-contain">
              {choice.parts.map(({ partId, name }) => (
                <li key={partId}>
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => void load(choice.url, partId)}
                    className="w-full truncate rounded px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    {name}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </form>
    </div>
  );
}

/** One that was picked in the list, and the two ways to put it on the robot. */
export function BoughtPartCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly part: CadBoughtPart;
  /** What agents call it. */
  readonly label: string;
  readonly canPlace: boolean;
  /** Why it could not be removed, null when nothing went wrong. */
  readonly failure: unknown;
  readonly onPlace: () => void;
  readonly onForget: () => void;
}) {
  const { part } = props;
  const gt = useGT();
  const messages = useMessages();
  return (
    <div
      className={cn(CAD_SURFACE_CLASS, "flex max-w-full flex-wrap items-center gap-2 px-3 py-2")}
    >
      <div role="status" className="min-w-0 flex-1">
        <p className="font-medium wrap-anywhere">{part.name}</p>
        <p className="text-muted-foreground">
          {gt`From another document, version ${{ version: part.version }}. It never changes by itself.`}
        </p>
        {props.failure === null ? null : (
          <p role="alert" className="text-destructive-foreground">
            {cadFailureText(props.failure, messages)}
          </p>
        )}
      </div>
      <AskAgent
        threadRef={props.threadRef}
        isOfOtherPart={false}
        text={`${gt`Place this bought part in the assembly: ${{ name: props.label }}`} `}
      />
      <Button size="xs" variant="outline" disabled={!props.canPlace} onClick={props.onPlace}>
        <T>Place it myself</T>
      </Button>
      <Button size="xs" variant="ghost-muted" onClick={props.onForget}>
        <T>Remove from list</T>
      </Button>
    </div>
  );
}
