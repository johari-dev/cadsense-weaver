import { T } from "gt-react";
import type { LucideIcon } from "lucide-react";
import { type ReactNode, useRef } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";

/** Asks before something that is hard to take back. Cancel has the focus, so a stray Enter is safe. */
export function CadConfirm(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  /** What the user must know before answering. Read out with the description when this opens. */
  readonly warnings?: ReadonlyArray<ReactNode>;
  readonly alternative?: { readonly label: string; readonly onClick: () => void };
  readonly confirmLabel: string;
  readonly confirmIcon?: LucideIcon;
  readonly variant: "default" | "destructive";
  readonly onConfirm: () => void;
  readonly children?: ReactNode;
}) {
  const Icon = props.confirmIcon;
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogPopup initialFocus={cancel}>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>
            {props.description}
            {props.warnings?.map((warning, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- fixed places, and none has a state
              <span key={index} className="mt-1.5 block text-warning-foreground empty:hidden">
                {warning}
              </span>
            ))}
          </AlertDialogDescription>
          {props.children}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose ref={cancel} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {props.alternative ? (
            <AlertDialogClose
              render={<Button variant="outline" />}
              onClick={props.alternative.onClick}
            >
              {props.alternative.label}
            </AlertDialogClose>
          ) : null}
          <Button
            variant={props.variant}
            onClick={() => {
              props.onOpenChange(false);
              props.onConfirm();
            }}
          >
            {Icon ? <Icon aria-hidden /> : null}
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
