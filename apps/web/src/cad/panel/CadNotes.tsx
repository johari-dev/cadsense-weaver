import {
  CadRequestError,
  OnshapeWrongAccountError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { OpenOnshapeButton } from "./OpenOnshapeButton";
import { OtherAccount } from "./OtherAccount";
import type { CadAction, CadActions } from "./useCadActions";

export const useOnshapeSession = ({ environmentId }: ScopedThreadRef) =>
  useEnvironmentQuery(cadEnvironment.session({ environmentId, input: {} }));

/** With `label` first, what a button's tooltip says that works with Onshape: also as whom. */
export function useTooltipWithAccount(threadRef: ScopedThreadRef, label: string) {
  const gt = useGT();
  const session = useOnshapeSession(threadRef).data;
  return session?._tag === "signed-in"
    ? `${label}\n${gt`Signed in as ${{ name: session.name }}`}`
    : label;
}

/** Fills the panel while there is no model to put it over. */
export function Centered(props: {
  readonly title: string;
  readonly text?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-5 scrollbar-gutter-both">
      <div className="flex w-full max-w-82 flex-col items-center gap-3.5 text-center">
        <div role="status">
          <h2 className="text-sm font-medium">{props.title}</h2>
          {props.text ? <p className="text-muted-foreground">{props.text}</p> : null}
        </div>
        {props.children}
      </div>
    </div>
  );
}

export const RetryButton = (props: { readonly onClick: () => void }) => (
  <Button size="xs" variant="outline" onClick={props.onClick}>
    <T>Try again</T>
  </Button>
);

const FAILED_TITLES = {
  import: msg("Could not open the link."),
  cancel: msg("Could not cancel."),
  "open-part": msg("Could not open the part."),
  start: msg("Could not start a new part."),
  send: msg("Could not send."),
  sync: msg("Could not sync."),
  apply: msg("Could not send."),
  merge: msg("Could not merge."),
  stop: msg("Could not stop."),
  check: msg("Could not check the merge."),
  discard: msg("Could not delete the temporary branch."),
} satisfies Record<CadAction, unknown>;

const isRequestError = Schema.is(CadRequestError);
const isWrongAccount = Schema.is(OnshapeWrongAccountError);

/** What came of the last click, when that failed. */
export function ActionFailure(props: {
  readonly actions: CadActions;
  readonly id?: string;
  /** See `OtherAccount`. */
  readonly onSwitchAccount?: () => () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const { failed } = props.actions;
  if (failed === null) return null;
  const isNeither =
    failed.action === "import" &&
    isRequestError(failed.error) &&
    failed.error.reason === "not-a-part-studio";
  // Nothing is open yet, so there is no other account that the user would have to go back to.
  const hasSwitched = failed.action === "import" && isWrongAccount(failed.error);
  return (
    <>
      <p id={props.id} role="alert" className="text-destructive-foreground">
        {messages(FAILED_TITLES[failed.action])}{" "}
        {isNeither
          ? gt`This link does not open an Onshape Part Studio or assembly.`
          : hasSwitched
            ? gt`Your Onshape account changed while the link was opening. Try again.`
            : cadFailureText(failed.error, messages)}
      </p>
      <OpenOnshapeButton error={failed.error} />
      {hasSwitched ? null : (
        <OtherAccount
          actions={props.actions}
          error={failed.error}
          onSwitch={props.onSwitchAccount}
        />
      )}
    </>
  );
}
