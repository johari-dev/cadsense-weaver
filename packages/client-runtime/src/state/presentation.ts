import type { MarkedText } from "../errors/translatable.ts";
import type { EnvironmentId, ServerConfig, ServerProvider } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import {
  presentConnectionState,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  type EnvironmentServerConfig,
} from "../connection/presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  const leftIter = left.entries();
  const rightIter = right.entries();
  for (let index = 0; index < left.size; index += 1) {
    const leftEntry = leftIter.next().value!;
    const rightEntry = rightIter.next().value!;
    if (leftEntry[0] !== rightEntry[0] || leftEntry[1] !== rightEntry[1]) {
      return false;
    }
  }
  return true;
}

function sameConnection(
  left: EnvironmentConnectionPresentation,
  right: EnvironmentConnectionPresentation,
): boolean {
  return left.phase === right.phase && left.error === right.error && left.traceId === right.traceId;
}

function withoutProviders(
  config: ServerConfig | null,
  previous: EnvironmentServerConfig | null,
): EnvironmentServerConfig | null {
  if (config === null) {
    return null;
  }
  const { providers: _providers, ...next } = config;
  if (previous === null) {
    return next;
  }
  const keys = Object.keys(next) as Array<keyof EnvironmentServerConfig>;
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => key in previous && previous[key] === next[key])
    ? previous
    : next;
}

/** The local server's connection and config, by environment id. */
export function createEnvironmentPresentationAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const presentationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(input.catalogValueAtom).entries.get(environmentId);
      if (entry === undefined) {
        return null;
      }
      const state = AsyncResult.getOrElse(
        get(input.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const previous = Option.getOrNull(get.self<EnvironmentPresentation | null>());
      // The supervisor never publishes this placeholder; it starts out connecting.
      const connection: EnvironmentConnectionPresentation =
        state === AVAILABLE_CONNECTION_STATE
          ? { phase: "connecting", error: null, traceId: null }
          : presentConnectionState(state);
      const next = {
        entry,
        connection:
          previous !== null && sameConnection(previous.connection, connection)
            ? previous.connection
            : connection,
        serverConfig: withoutProviders(
          get(input.serverConfigValueAtom(environmentId)),
          previous?.serverConfig ?? null,
        ),
      } satisfies EnvironmentPresentation;
      return previous !== null &&
        previous.entry === next.entry &&
        previous.connection === next.connection &&
        previous.serverConfig === next.serverConfig
        ? previous
        : next;
    }).pipe(Atom.withLabel(`environment-presentation:${environmentId}`)),
  );

  const connectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(presentationAtom(environmentId))?.connection.phase),
  );

  const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(presentationAtom(environmentId))?.connection ?? null),
  );

  /** One value per environment that has one, keeping the previous map while nothing changed. */
  const byEnvironment = <A>(
    label: string,
    read: (get: Atom.AtomContext, environmentId: EnvironmentId) => A | null | undefined,
  ) =>
    Atom.make((get): ReadonlyMap<EnvironmentId, A> => {
      const next = new Map<EnvironmentId, A>();
      for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
        const value = read(get, environmentId);
        if (value != null) next.set(environmentId, value);
      }
      const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, A>>());
      return previous !== null && mapsEqual(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(label));

  return {
    presentationAtom,
    connectionAtom,
    connectionPhaseAtom,
    presentationsAtom: byEnvironment("environment-presentations", (get, environmentId) =>
      get(presentationAtom(environmentId)),
    ),
    // Without providers, so capability checks on every sidebar row and markdown link skip
    // provider status pushes.
    serverConfigsAtom: byEnvironment(
      "environment-server-configs-without-providers",
      (get, environmentId) => get(presentationAtom(environmentId))?.serverConfig,
    ),
    providersByEnvironmentAtom: byEnvironment(
      "environment-providers",
      (get, environmentId): ReadonlyArray<ServerProvider> | undefined =>
        get(input.serverConfigValueAtom(environmentId))?.providers,
    ),
  };
}

export interface EnvironmentConnectionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  /** `connectionError` as marked text; display sites resolve it with `resolveMarkedText`. */
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
}

export function projectEnvironmentConnectionSummary(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation,
): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: environment.entry.target.label,
    connectionState: environment.connection.phase,
    connectionError: environment.connection.error,
    ...(environment.connection.i18nError === undefined
      ? {}
      : { i18nConnectionError: environment.connection.i18nError }),
    connectionErrorTraceId: environment.connection.traceId,
  };
}

export function createEnvironmentSummaryAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
}) {
  /** Keeps the previous list while its items are the same. */
  const stableList = <A>(
    label: string,
    same: (left: A, right: A) => boolean,
    read: (get: Atom.AtomContext) => ReadonlyArray<A>,
  ) =>
    Atom.make((get) => {
      const next = read(get);
      const previous = Option.getOrNull(get.self<ReadonlyArray<A>>());
      return previous !== null &&
        previous.length === next.length &&
        next.every((value, index) => same(value, previous[index]!))
        ? previous
        : next;
    }).pipe(Atom.withLabel(label));

  const environmentIdsAtom = stableList<EnvironmentId>("environment-ids", Object.is, (get) => [
    ...get(input.catalogValueAtom).entries.keys(),
  ]);
  const identitiesAtom = stableList<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>(
    "environment-identities",
    (left, right) => left.environmentId === right.environmentId && left.label === right.label,
    (get) =>
      Array.from(get(input.catalogValueAtom).entries, ([environmentId, entry]) => ({
        environmentId,
        label: entry.target.label,
      })),
  );
  const environmentsAtom = stableList<EnvironmentConnectionSummary>(
    "environment-connection-summaries",
    (left, right) =>
      left.environmentId === right.environmentId &&
      left.environmentLabel === right.environmentLabel &&
      left.connectionState === right.connectionState &&
      left.connectionError === right.connectionError &&
      left.connectionErrorTraceId === right.connectionErrorTraceId,
    (get) =>
      get(environmentIdsAtom).flatMap((environmentId) => {
        const presentation = get(input.presentationAtom(environmentId));
        return presentation === null
          ? []
          : [projectEnvironmentConnectionSummary(environmentId, presentation)];
      }),
  );
  const connectedEnvironmentIdsAtom = stableList<EnvironmentId>(
    "connected-environment-ids",
    Object.is,
    (get) =>
      get(environmentIdsAtom).filter(
        (id) => get(input.presentationAtom(id))?.connection.phase === "connected",
      ),
  );
  return { environmentIdsAtom, connectedEnvironmentIdsAtom, identitiesAtom, environmentsAtom };
}
