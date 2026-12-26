import { T, useGT } from "gt-react";
import { CloudUploadIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

export function CadSendButton({
  asksForLink,
  ...props
}: Pick<ComponentProps<typeof Button>, "type" | "disabled" | "onClick" | "onPointerDown"> & {
  readonly asksForLink?: boolean;
}) {
  const gt = useGT();
  const label = gt`Send to Onshape`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          size={props.type === "submit" ? "sm" : "xs"}
          aria-label={label}
          aria-description={asksForLink ? gt`Choose an empty Part Studio first.` : undefined}
          {...props}
        >
          <CloudUploadIcon aria-hidden />
          <T>Send</T>
        </Button>
      }
    />
  );
}
