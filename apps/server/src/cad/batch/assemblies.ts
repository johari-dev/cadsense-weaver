import {
  type CadAssemblyCheck,
  type CadPartStudioRef,
  type OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  type OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OnshapeBridge } from "../OnshapeBridge.ts";

const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, elementType: Schema.String }),
  ),
);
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

/** `Spacer <2>` is a copy of `Spacer`. */
const partOf = (name: string | null | undefined) => (name ?? "").replace(/ <\d+>$/, "") || "A part";

/**
 * Compares the assemblies on a branch with those in main. Onshape keeps a copy whose part is gone where
 * it was and only empties its `partId`, so nothing else tells. Never fails: the send is fine without it.
 */
export const checkAssemblies = Effect.fn("checkAssemblies")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly source: CadPartStudioRef;
  readonly accountId: OnshapeUserId;
  readonly branchId: OnshapeWorkspaceId;
  readonly microversionId: OnshapeMicroversionId;
}) {
  const { bridge, accountId, branchId, microversionId } = input;
  const { documentId, elementId, workspaceId: mainId } = input.source;
  const get = Effect.fnUntraced(function* (path: string) {
    const { status, body } = yield* bridge.call({ route: "read", method: "GET", path, accountId });
    return status === 200 ? body : yield* new OnshapeUnavailableError({ maybeSent: true });
  });
  /** This Part Studio's copies in one assembly, by their id. */
  const copiesIn = Effect.fnUntraced(function* (workspaceId: OnshapeWorkspaceId, tab: string) {
    const { rootAssembly } = yield* Effect.flatMap(
      get(`/assemblies/d/${documentId}/w/${workspaceId}/e/${tab}`),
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
    const without = [...(yield* copiesIn(branchId, tab.id)).values()].filter(
      ({ partId }) => !partId,
    );
    if (without.length === 0) return [];
    const inMain = yield* copiesIn(mainId, tab.id);
    const parts = Map.groupBy(
      without.filter(({ id }) => inMain.get(id)?.partId),
      ({ name }) => partOf(name),
    );
    return Array.from(parts, ([part, copies]) => ({
      assembly: tab.name,
      part,
      copies: copies.length,
    }));
  });
  const orNull = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not check an assembly for lost parts.", { error }).pipe(
          Effect.as(null),
        ),
      ),
    );

  const tabs = yield* orNull(
    Effect.flatMap(get(`/documents/d/${documentId}/m/${microversionId}/elements`), decodeTabs),
  );
  if (tabs === null) return { lostParts: [], isComplete: false } satisfies CadAssemblyCheck;
  const found = yield* Effect.forEach(
    tabs.filter(({ elementType }) => elementType === "ASSEMBLY"),
    (tab) => orNull(lostIn(tab)),
    { concurrency: 4 },
  );
  return {
    lostParts: found.flatMap((lost) => lost ?? []),
    isComplete: !found.includes(null),
  } satisfies CadAssemblyCheck;
});
