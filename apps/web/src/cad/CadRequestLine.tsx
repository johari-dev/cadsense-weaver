import type { CadRequestState, MessageId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import { BoxIcon, HistoryIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import {
  selectThreadRightPanelState,
  useHasOwnRightPanel,
  useRightPanelStore,
} from "../rightPanelStore";
import { useEnvironmentQueryData, useEnvironmentQuerySelector } from "../state/query";
import { isOfPart } from "./panel/cadStage";
import { cadEnvironment } from "./panel/cadEnvironment";
import { lookBack, useLookBack } from "./panel/lookBack";

type RequestsResult = Atom.Type<ReturnType<typeof cadEnvironment.requests>>;

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly text: string;
}

const nothing = () => null;

/** Under a message that changed the thread's CAD part: how much, and the way back to before it. */
export function CadRequestLine(props: Props) {
  // Any other thread asks the server nothing.
  const hasCad = useRightPanelStore(({ byThreadKey }) =>
    selectThreadRightPanelState(byThreadKey, props.threadRef).surfaces.some(
      ({ kind }) => kind === "cad",
    ),
  );
  // A side chat beside its parent has no panel of its own to show anything in.
  const hasPanel = useHasOwnRightPanel(props.threadRef);
  return hasCad && hasPanel ? <Line {...props} /> : null;
}

function Line({ threadRef, messageId, text }: Props) {
  const { environmentId, threadId } = threadRef;
  const target = { environmentId, input: { threadId } };
  // The server watches the working files for as long as somebody asks for this, so it has to come before
  // the first message has a line.
  useEnvironmentQuerySelector(cadEnvironment.localCopy(target), nothing);
  const request = useEnvironmentQuerySelector(
    cadEnvironment.requests(target),
    (result: RequestsResult) =>
      AsyncResult.getOrElse(result, () => null)?.find((one) => one.messageId === messageId),
  );
  return request === undefined ? null : (
    <RequestLine threadRef={threadRef} request={request} text={text} />
  );
}

function RequestLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: CadRequestState;
  readonly text: string;
}) {
  const { threadRef, request, text } = props;
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const copy = useEnvironmentQueryData(
    cadEnvironment.localCopy({ environmentId, input: { threadId } }),
  )?.copy;
  const isShown = useLookBack(threadRef, ({ shownId }) => shownId === request.before.milestoneId);
  // Of another part than the one that is open, there is nothing to compare it with.
  if (!copy || !isOfPart(request.before, copy)) return null;
  const { before, changes, isInDraft, keptIn } = request;
  // Not in the draft is also what was merged and synced since. Only what the user went back from is gone.
  const isGone = !isInDraft && keptIn !== null;
  const show = isShown ? gt`Showing before this` : gt`Show before this`;
  const count =
    isGone || changes === null
      ? null
      : gt`${plural(
          { count: changes },
          {
            one: part`${{ count: changes }} change to the model`,
            other: part`${{ count: changes }} changes to the model`,
          },
        )}`;
  return (
    <div className="flex max-w-[80%] flex-wrap items-center justify-end gap-x-1 pe-1 text-xs text-muted-foreground">
      {isGone ? (
        <span>
          <T>Not in the model now</T>
        </span>
      ) : count === null ? (
        <span>
          <T>Changed the model</T>
        </span>
      ) : (
        <SharedTooltipTrigger
          label={count}
          render={
            <span
              role="img"
              aria-label={count}
              tabIndex={0}
              className="inline-flex items-center gap-1 rounded-sm tabular-nums"
            >
              <BoxIcon aria-hidden className="size-3.5" />
              <span className="pointer-coarse:hidden">{changes}</span>
              <span className="hidden pointer-coarse:inline">{count}</span>
            </span>
          }
        />
      )}
      {request.hasNoShape ? null : (
        <SharedTooltipTrigger
          label={show}
          render={
            <Button
              size="xs-multiline"
              variant={isShown ? "secondary" : "ghost-muted"}
              className="pointer-coarse:min-h-11"
              aria-label={show}
              aria-pressed={isShown}
              onClick={() => lookBack(threadRef, before.milestoneId, text)}
            >
              <HistoryIcon aria-hidden />
              <span className="hidden pointer-coarse:inline">{show}</span>
            </Button>
          }
        />
      )}
      {!isGone ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          className="pointer-coarse:min-h-11"
          onClick={() => lookBack(threadRef, keptIn, null)}
        >
          <T>Show what was there</T>
        </Button>
      )}
    </div>
  );
}
