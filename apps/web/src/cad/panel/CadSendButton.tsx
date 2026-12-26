import { T, useGT } from "gt-react";
import { CloudUploadIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

export function CadSendButton(
  props: Pick<
    ComponentProps<typeof Button>,
    "type" | "disabled" | "onClick" | "onPointerDown" | "aria-describedby"
  >,
) {
  const gt = useGT();
  const label = gt`Send to Onshape`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          className="pointer-coarse:min-h-11"
          size={props.type === "submit" ? "sm" : "xs"}
          aria-label={label}
          {...props}
        >
          <CloudUploadIcon aria-hidden />
          <T>Send</T>
        </Button>
      }
    />
  );
}
