import { CadRequestError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  BoxesIcon,
  BoxIcon,
  EyeIcon,
  HistoryIcon,
  LayersIcon,
  LockIcon,
  LogInIcon,
  type LucideIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { RefreshIcon } from "../../components/ui/refresh-icon";
import { cn } from "../../lib/utils";
import { cadFailureText } from "../panel/cadErrorText";
import { OpenOnshapeButton } from "../panel/OpenOnshapeButton";
import type { StartLink } from "./useStartLink";

const isRequestError = Schema.is(CadRequestError);

/** Under the field: what the link is, and the one thing to do about it. */
export default function StartLinkCard({ link }: { readonly link: StartLink }) {
  const gt = useGT();
  const messages = useMessages();
  const { step, status } = link;
  switch (step._tag) {
    case "idle":
      return null;
    case "reading":
    case "opening":
      return (
        <div className="flex flex-col items-center gap-3 py-4 text-center text-sm">
          <div role="status">
            <p className="font-medium">
              {step._tag === "opening" && step.name !== null
                ? gt`Opening ${{ name: step.name }}`
                : gt`Opening the link`}
            </p>
            {step._tag === "opening" && step.isOpen ? null : (
              <p className="text-muted-foreground">{gt`Weaver is reading it from Onshape.`}</p>
            )}
          </div>
          <Button size="sm" variant="outline" onClick={link.cancel}>
            <T>Cancel</T>
          </Button>
        </div>
      );
    case "sign-in": {
      const isWaiting = status._tag === "signing-in";
      return (
        <Card
          icon={LogInIcon}
          title={gt`Sign in to Onshape to open it`}
          text={
            isWaiting
              ? gt`Waiting for you to sign in on Onshape's page…`
              : step.closedEarly
                ? gt`The Onshape window closed before you signed in.`
                : gt`On Onshape's own page. Agents cannot get into that window. Then it goes on by itself.`
          }
        >
          <Button size="sm" onClick={() => void link.signIn()}>
            {isWaiting ? gt`Show window` : gt`Sign in`}
          </Button>
        </Card>
      );
    }
    case "choose":
      return (
        <Card icon={LayersIcon} title={gt`What should open?`}>
          <ul className="-ms-7 flex max-h-72 flex-1 flex-col overflow-y-auto">
            {step.link.tabs.map(({ url, name, kind }) => (
              <li key={url}>
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    const { name: document, isViewOnly } = step.link;
                    void link.choose({ url, name: document, isViewOnly, hasConfiguration: false });
                  }}
                >
                  {kind === "assembly" ? <BoxesIcon /> : <BoxIcon />}
                  <span className="truncate">{name}</span>
                  <span className="ms-auto text-xs font-normal text-muted-foreground">
                    {kind === "assembly" ? gt`Assembly` : gt`Part Studio`}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      );
    case "saved":
      return (
        <Card
          icon={HistoryIcon}
          title={gt`This link is of a saved version`}
          text={gt`Weaver opens the document as it is now, in its main workspace. That can differ from the version.`}
        >
          <Button size="sm" variant="outline" onClick={() => void link.start(step.link.mainUrl)}>
            <ArrowRightIcon />
            <T>Open the main workspace</T>
          </Button>
        </Card>
      );
    case "ask": {
      const { tab } = step;
      return (
        <Card
          icon={EyeIcon}
          title={
            tab.isViewOnly
              ? gt`You can only view this document`
              : gt`This link is of another configuration`
          }
          text={[
            tab.isViewOnly &&
              gt`It opens, and your changes stay on this computer. To send them, you need a copy of your own in Onshape.`,
            tab.hasConfiguration &&
              gt`Weaver opens the default configuration, which can have other sizes.`,
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <Button size="sm" variant="outline" onClick={() => void link.open(tab)}>
            <ArrowRightIcon />
            <T context="verb, opens the link">Open</T>
          </Button>
        </Card>
      );
    }
    case "failed": {
      const { error, landing } = step;
      const reason = isRequestError(error) ? error.reason : null;
      const tryAgain = (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void (landing === undefined ? link.start(link.text) : link.retryLanding(landing))
          }
        >
          <RefreshIcon />
          <T>Try again</T>
        </Button>
      );
      if (reason === "no-access")
        return (
          <Card
            isError
            icon={LockIcon}
            title={
              status._tag === "signed-in"
                ? gt`${{ name: status.name }} can't open this link`
                : gt`Could not open the link.`
            }
            text={gt`Ask the owner to share the document with you, or use the account that has it. It may also have been deleted.`}
          >
            <Button size="sm" variant="outline" onClick={() => void link.switchAccount()}>
              <LogInIcon />
              <T>Switch account</T>
            </Button>
            {tryAgain}
          </Card>
        );
      return (
        <Card
          isError
          icon={TriangleAlertIcon}
          title={gt`Could not open the link.`}
          text={
            reason === "not-a-part-studio"
              ? gt`This link does not open an Onshape Part Studio or assembly.`
              : cadFailureText(error, messages)
          }
        >
          {/* The same link is wrong again. Whatever else went wrong can be over. */}
          {reason === null || reason === "project-failed" || reason === "storage-failed"
            ? tryAgain
            : null}
          <OpenOnshapeButton error={error} />
        </Card>
      );
    }
  }
}

function Card(props: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly text?: string;
  readonly isError?: boolean;
  readonly children?: ReactNode;
}) {
  const { icon: Icon } = props;
  return (
    <section
      {...(props.isError && { role: "alert" })}
      className="rounded-xl border border-input bg-card px-4 py-3.5 text-sm"
    >
      <h2 className="flex items-center gap-3 font-medium">
        <Icon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            props.isError ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        />
        {props.title}
      </h2>
      {props.text ? <p className="mt-1 ps-7 text-muted-foreground">{props.text}</p> : null}
      <div className="flex flex-wrap gap-2 ps-7 pt-3 empty:hidden">{props.children}</div>
    </section>
  );
}
