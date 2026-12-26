import { mSource, msg, useGT, plural, part } from "gt-react";

import { useIsCadOnItsWay } from "../../cad/chatLinks";
import { composerTargetKey, type ComposerThreadTarget } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { usePreparingComposerImages } from "./preparingComposerImages";

export const HELD_COMPOSER_SEND_BANNER_ID = "held-composer-send";

function HeldComposerSendStatus({
  draftTarget,
  threadKey,
}: {
  readonly draftTarget: ComposerThreadTarget;
  readonly threadKey: string;
}) {
  const gt = useGT();
  const preparingCount = usePreparingComposerImages(composerTargetKey(draftTarget)).length;
  const isCadOnItsWay = useIsCadOnItsWay(threadKey);
  const label =
    preparingCount > 0
      ? gt`${plural(
          { count: preparingCount },
          {
            one: "Sending once image is ready",
            other: part`Sending once ${{ count: preparingCount }} images are ready`,
          },
        )}`
      : isCadOnItsWay
        ? gt`Sending once the CAD is open`
        : gt`Sending message`;
  return <span aria-live="polite">{label}</span>;
}

/** Shown while a send waits for pasted or dropped images to finish compressing, or for the CAD of a link. */
export function heldComposerSendBannerItem(
  input: {
    readonly draftTarget: ComposerThreadTarget;
    readonly threadKey: string;
    readonly onCancel: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: HELD_COMPOSER_SEND_BANNER_ID,
    variant: "info",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title: <HeldComposerSendStatus draftTarget={input.draftTarget} threadKey={input.threadKey} />,
    description: resolve(msg("Edit or press Esc to cancel")),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onCancel}
      >
        {resolve(msg("Cancel"))}
      </Button>
    ),
  };
}
