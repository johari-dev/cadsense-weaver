import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { Atom } from "effect/reactivity";

import { useQuietThreadShell, type useProject } from "~/state/entities";
import { EMPTY_SERVER_PROVIDERS, providersIgnoringCheckedAtAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadHoverCard } from "./ThreadHoverCard";

type ChipProject = NonNullable<ReturnType<typeof useProject>>;

const EMPTY_PROVIDERS_ATOM = Atom.make(EMPTY_SERVER_PROVIDERS).pipe(
  Atom.withLabel("web-thread-chip-hover-card-empty-providers"),
);

export function ThreadChipHoverCard(props: {
  threadRef: ScopedThreadRef;
  title: string;
  project: ChipProject | null;
}) {
  const shell = useQuietThreadShell(props.threadRef);
  const instanceId = shell
    ? (shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId)
    : null;
  const provider = useAtomValue(
    shell && instanceId
      ? providersIgnoringCheckedAtAtom(shell.environmentId)
      : EMPTY_PROVIDERS_ATOM,
    (providers) =>
      instanceId ? (providers.find((entry) => entry.instanceId === instanceId) ?? null) : null,
  );
  const model = shell
    ? provider?.models.find((entry) => entry.slug === shell.modelSelection.model)
    : undefined;
  const modelLabel = model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : shell?.modelSelection.model.trim();
  return (
    <ThreadHoverCard title={props.title}>
      {props.project ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProjectFavicon project={props.project} className="size-3 shrink-0" />
          <div
            className="min-w-0 truncate text-foreground/75"
            dir={textDirection(props.project.title)}
          >
            {props.project.title}
          </div>
        </div>
      ) : null}
      {provider && modelLabel ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={resolveProviderInstanceDisplayName(provider)}
            iconClassName="size-3 shrink-0 opacity-60"
          />
          <div className="min-w-0 truncate text-foreground/75">{modelLabel}</div>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
