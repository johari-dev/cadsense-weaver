import {
  type CadAssemblyCheck,
  type CadPartStudioRef,
  type OnshapeMicroversionId,
  type OnshapeUserId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type OnshapeBridge, unusableAnswer } from "../OnshapeBridge.ts";
import { partIdentities } from "../readGeometry.ts";

const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, elementType: Schema.String }),
  ),
);
const decodeUnconfigured = Schema.decodeUnknownEffect(
  Schema.Struct({
    configurationParameters: Schema.Tuple([]),
    currentConfiguration: Schema.optionalKey(Schema.Tuple([])),
    microversionSkew: Schema.optionalKey(Schema.Literal(false)),
    sourceMicroversion: Schema.optionalKey(Schema.String),
  }),
);
const decodeVersion = Schema.decodeUnknownEffect(Schema.Struct({ microversion: Schema.String }));
/** An assembly inside another one is a tab of its own, so only the outermost copies are looked at. */
const decodeAssembly = Schema.decodeUnknownEffect(
  Schema.Struct({
    rootAssembly: Schema.Struct({
      instances: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          documentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          documentVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
          elementId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          partId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  }),
);

/** For all the reading together. The user waits for it, and the merge is safe without. */
const READING_MS = 12_000;
/** For the last question after that, whether main is still the one the branch was made from. */
const ASKING_MAIN_MS = 3_000;

/** `Spacer <2>` is a copy of `Spacer`. */
const partOf = (name: string | null | undefined) => name?.replace(/ <\d+>$/, "") || null;

/**
 * Compares the assemblies on a branch with those in main. Onshape keeps a copy whose part is gone where
 * it was and only empties its `partId`, so nothing else tells. Never fails: the send is fine without it.
 */
export const checkAssemblies = Effect.fn("checkAssemblies")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly source: CadPartStudioRef;
  readonly accountId: OnshapeUserId;
  readonly microversionId: OnshapeMicroversionId;
  readonly branchParts?: ReturnType<typeof partIdentities>;
  /** Main's parts in `checkedAgainst`, null when Onshape did not say. Asked for here when absent. */
  readonly mainParts?: ReturnType<typeof partIdentities>;
  /** What the branch was made from. Main at another version may have got parts back, or lost others. */
  readonly checkedAgainst: OnshapeMicroversionId | null;
}) {
  const { bridge, accountId, microversionId, checkedAgainst } = input;
  const { documentId, elementId, workspaceId: mainId } = input.source;
  const get = Effect.fnUntraced(function* (path: string) {
    const { status, body } = yield* bridge.call({ route: "read", method: "GET", path, accountId });
    return status === 200 ? body : yield* unusableAnswer(status);
  });
  // Retry only the unanswered read, inside the same deadline. Respect a block or a sign-out.
  const read = <A>(path: string, decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
    Effect.flatMap(get(path), decode).pipe(
      Effect.retry({
        times: 1,
        while: (error) => error._tag === "OnshapeUnavailableError" || error._tag === "SchemaError",
      }),
    );
  /**
   * This Part Studio's copies in one assembly, by their id. At a version, because a workspace can still answer from
   * before the last write.
   */
  const copiesIn = Effect.fnUntraced(function* (at: string, tab: string) {
    const { rootAssembly } = yield* read(
      `/assemblies/d/${documentId}/${at}/e/${tab}`,
      decodeAssembly,
    );
    return new Map(
      rootAssembly.instances
        .filter(
          (copy) =>
            copy.elementId === elementId && copy.documentId === documentId && !copy.documentVersion,
        )
        .map((copy) => [copy.id, copy]),
    );
  });
  const lostIn = Effect.fnUntraced(function* (tab: { readonly id: string; readonly name: string }) {
    const without = [...(yield* copiesIn(`m/${microversionId}`, tab.id)).values()].filter(
      ({ partId }) => !partId,
    );
    if (without.length === 0) return [];
    const inMain = yield* copiesIn(
      checkedAgainst === null ? `w/${mainId}` : `m/${checkedAgainst}`,
      tab.id,
    );
    // By id, because two parts can have the same name.
    const parts = Map.groupBy(
      without.filter(({ id }) => inMain.get(id)?.partId),
      ({ id }) => inMain.get(id)?.partId,
    );
    return Array.from(parts.values(), (copies) => ({
      assembly: tab.name,
      part: partOf(copies[0]?.name),
      copies: copies.length,
    }));
  });
  const mainNow = read(
    `/documents/d/${documentId}/w/${mainId}/currentmicroversion`,
    decodeVersion,
  ).pipe(Effect.map(({ microversion }) => microversion));
  const orNull = <A, E>(effect: Effect.Effect<A, E>, millis: number) =>
    effect.pipe(
      Effect.timeout(millis),
      Effect.catch((error) =>
        Effect.logWarning("Could not check an assembly for lost parts.", { error }).pipe(
          Effect.as(null),
        ),
      ),
    );
  const end = (yield* Clock.currentTimeMillis) + READING_MS;
  /** Null as well when the time is up before it begins. */
  const inTime = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      now < end ? orNull(effect, end - now) : Effect.succeed(null),
    );

  const keepsAllParts = Effect.gen(function* () {
    if (checkedAgainst === null) return false;
    const tab = `d/${documentId}/m/${checkedAgainst}/e/${elementId}`;
    const main =
      input.mainParts === undefined
        ? partIdentities(yield* get(`/parts/${tab}`), elementId, checkedAgainst)
        : input.mainParts;
    if (!main) return false;
    // A split or join can keep an id. Require the same underlying part and kind too.
    // A new part may have no identity yet. Only the parts in main need one.
    for (const { partId, partIdentity, bodyType } of main.values()) {
      const part = input.branchParts?.get(partId);
      if (
        partIdentity === null ||
        part?.partIdentity !== partIdentity ||
        part.bodyType !== bodyType
      )
        return false;
    }
    // Even an empty list is only the default. A copy in another configuration could lose its part.
    const { sourceMicroversion } = yield* decodeUnconfigured(
      yield* get(`/elements/${tab}/configuration`),
    );
    return sourceMicroversion === undefined || sourceMicroversion === checkedAgainst;
  });
  // Reserve most of the reading time for the assemblies if either question goes unanswered.
  if (yield* orNull(keepsAllParts, 2_000)) return { lostParts: [], isComplete: true };

  const nothingSure: CadAssemblyCheck = { lostParts: [], isComplete: false };
  const tabs = yield* inTime(
    read(`/documents/d/${documentId}/m/${microversionId}/elements`, decodeTabs),
  );
  if (tabs === null) return nothingSure;
  const found = yield* Effect.forEach(
    tabs.filter(({ elementType }) => elementType === "ASSEMBLY"),
    (tab) => inTime(lostIn(tab)),
    { concurrency: 4 },
  );
  const lostParts = found.flatMap((lost) => lost ?? []);
  if (lostParts.length > 0 && (yield* orNull(mainNow, ASKING_MAIN_MS)) !== checkedAgainst)
    return nothingSure;
  return { lostParts, isComplete: !found.includes(null) } satisfies CadAssemblyCheck;
});
