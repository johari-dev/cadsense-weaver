import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleWelcomePayload,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";
import { mergeWithDefaultKeybindings } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import { reuseProvidersIgnoringCheckedAt } from "./serverProviders.logic";
import {
  reuseProviderUpdateCandidates,
  type ProviderUpdateCandidate,
} from "../components/ProviderUpdateLaunchNotification.logic";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitRefreshedProviders: true,
});
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

interface PrimaryServerState {
  readonly config: ServerConfig | null;
  readonly latestEvent: ServerConfigStreamEvent | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

export const EMPTY_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_PRIMARY_SERVER_STATE: PrimaryServerState = {
  config: null,
  latestEvent: null,
  welcome: null,
};

const primaryServerStateAtom = Atom.make((get): PrimaryServerState => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) {
    return EMPTY_PRIMARY_SERVER_STATE;
  }

  const target = { environmentId, input: {} };
  const configProjection = AsyncResult.getOrElse(
    get(serverEnvironment.configProjection(target)),
    () => null,
  );
  const welcome = AsyncResult.getOrElse(get(serverEnvironment.welcome(target)), () => null);

  return {
    config: get(serverEnvironment.configValueAtom(environmentId)),
    // A cached snapshot can carry keybinding issues the user fixed while the app was closed.
    latestEvent: configProjection?.source === "live" ? configProjection.latestEvent : null,
    welcome,
  };
}).pipe(Atom.withLabel("web-primary-server-state"));

export const primaryServerConfigAtom = Atom.make(
  (get): ServerConfig | null => get(primaryServerStateAtom).config,
).pipe(Atom.withLabel("web-primary-server-config"));

export const primaryServerConfigEventAtom = Atom.make(
  (get): ServerConfigStreamEvent | null => get(primaryServerStateAtom).latestEvent,
).pipe(Atom.withLabel("web-primary-server-config-event"));

export const primaryServerWelcomeAtom = Atom.make(
  (get): ServerLifecycleWelcomePayload | null => get(primaryServerStateAtom).welcome,
).pipe(Atom.withLabel("web-primary-server-welcome"));

export const primaryServerLegacyThreadMigrationAtom = Atom.make(
  (get): ServerLifecycleLegacyThreadMigrationPayload | null => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null) {
      return null;
    }
    return AsyncResult.getOrElse(
      get(serverEnvironment.legacyThreadMigration({ environmentId, input: {} })),
      () => null,
    );
  },
).pipe(Atom.withLabel("web-primary-server-legacy-thread-migration"));

export const primaryServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(primaryServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-primary-server-settings"));

export const primaryServerProvidersAtom = Atom.make(
  (get): ReadonlyArray<ServerProvider> =>
    get(primaryServerConfigAtom)?.providers ?? EMPTY_SERVER_PROVIDERS,
).pipe(Atom.withLabel("web-primary-server-providers"));

// Selected before merging, so unrelated config updates keep the merged array.
const customKeybindingsAtom = Atom.make((get) => get(primaryServerConfigAtom)?.keybindings ?? null);

export const primaryServerKeybindingsAtom = Atom.make((get): ServerConfig["keybindings"] =>
  mergeWithDefaultKeybindings(get(customKeybindingsAtom) ?? []),
).pipe(Atom.withLabel("web-primary-server-keybindings"));

function sameProviderMaps(
  left: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
  right: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, providers] of left) {
    if (right.get(environmentId) !== providers) return false;
  }
  return true;
}

export const environmentProvidersIgnoringCheckedAtAtom = Atom.family(
  (environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<ServerProvider> | null => {
      const providers = get(serverEnvironment.providersValueAtom(environmentId));
      if (providers === null) return null;
      return reuseProvidersIgnoringCheckedAt(
        Option.getOrNull(get.self<ReadonlyArray<ServerProvider> | null>()),
        providers,
      );
    }).pipe(Atom.withLabel(`web-environment-providers-ignoring-checked-at:${environmentId}`)),
);

export const providersIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ReadonlyArray<ServerProvider> =>
      get(environmentProvidersIgnoringCheckedAtAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
  ).pipe(Atom.withLabel(`web-providers-ignoring-checked-at:${environmentId}`)),
);

const environmentProviderUpdateCandidatesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProviderUpdateCandidate> =>
    reuseProviderUpdateCandidates(
      Option.getOrNull(get.self<ReadonlyArray<ProviderUpdateCandidate>>()),
      get(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    ),
  ).pipe(Atom.withLabel(`web-provider-update-candidates:${environmentId}`)),
);

export const providerUpdateCandidatesByEnvironmentAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ProviderUpdateCandidate>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    next.set(environmentId, get(environmentProviderUpdateCandidatesAtom(environmentId)));
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ProviderUpdateCandidate>>>(),
  );
  return previous !== null && sameProviderMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-provider-update-candidates-by-environment"));

export const providersByEnvironmentIgnoringCheckedAtAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
    if (providers !== null) {
      next.set(environmentId, providers);
    }
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
  );
  return previous !== null && sameProviderMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-providers-by-environment-ignoring-checked-at"));

export function latestProviderCheckedAt(
  providers: ReadonlyArray<Pick<ServerProvider, "checkedAt">>,
): string | null {
  if (providers.length === 0) return null;
  return providers.reduce(
    (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
    providers[0]!.checkedAt,
  );
}

export const providerManualRefreshStampAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-provider-manual-refresh-stamp:${environmentId}`),
  ),
);

export function createProviderLastCheckedAtAtom(
  providersAtom: Atom.Atom<ReadonlyArray<Pick<ServerProvider, "checkedAt">> | null>,
  manualRefreshStampAtom: Atom.Atom<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>,
) {
  return Atom.make((get): string | null => {
    const serverCheckedAt = latestProviderCheckedAt(get(providersAtom) ?? EMPTY_SERVER_PROVIDERS);
    if (serverCheckedAt === null) return null;
    const manualRefresh = get(manualRefreshStampAtom);
    return manualRefresh !== null &&
      manualRefresh.serverCheckedAt === serverCheckedAt &&
      manualRefresh.refreshedAt > serverCheckedAt
      ? manualRefresh.refreshedAt
      : serverCheckedAt;
  });
}

export const providerLastCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  createProviderLastCheckedAtAtom(
    serverEnvironment.providersValueAtom(environmentId),
    providerManualRefreshStampAtom(environmentId),
  ).pipe(Atom.withLabel(`web-provider-last-checked-at:${environmentId}`)),
);
