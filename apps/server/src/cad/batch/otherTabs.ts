import {
  type CadPartStudioRef,
  OnshapeElementId,
  type OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  type OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OnshapeBridge } from "../OnshapeBridge.ts";

const Tab = Schema.Struct({
  id: OnshapeElementId,
  name: Schema.String,
  elementType: Schema.String,
});
type Tab = typeof Tab.Type;
const decodeTabs = Schema.decodeUnknownEffect(Schema.Array(Tab));
/** One table for each Variable Studio the tab uses, and one for its own variables. */
const decodeTables = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      variableStudioReference: Schema.NullOr(
        Schema.Struct({
          referenceElementId: Schema.String,
          referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          referenceVersionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);

/**
 * Everything in the document that uses one of these Variable Studios, directly or through another one. A
 * version of a tab says nothing about it: Onshape gives every tab a new one with every change.
 */
export const findUsers = Effect.fn("findUsers")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly source: CadPartStudioRef;
  readonly accountId: OnshapeUserId;
  readonly branchId: OnshapeWorkspaceId;
  readonly microversionId: OnshapeMicroversionId;
  readonly changed: ReadonlyArray<OnshapeElementId>;
}) {
  const { bridge, accountId, branchId, microversionId } = input;
  const { documentId, elementId } = input.source;
  const get = (path: string, query?: Readonly<Record<string, string>>) =>
    bridge.call({ route: "read", method: "GET", path, accountId, ...(query && { query }) });

  const listed = yield* get(`/documents/d/${documentId}/m/${microversionId}/elements`);
  const tabs = yield* decodeTabs(listed.body).pipe(
    Effect.catchTags({
      SchemaError: () => Effect.fail(new OnshapeUnavailableError({ maybeSent: true })),
    }),
  );
  const others = tabs.filter(
    ({ id, elementType }) =>
      id !== elementId &&
      !input.changed.includes(id) &&
      (elementType === "PARTSTUDIO" || elementType === "VARIABLESTUDIO"),
  );
  const read = yield* Effect.forEach(
    others,
    (tab) =>
      get(`/variables/d/${documentId}/w/${branchId}/e/${tab.id}/variables`, {
        includeValuesAndReferencedVariables: "true",
      }).pipe(
        Effect.map(({ status, body }) => ({
          tab,
          uses:
            status !== 200
              ? null
              : (Option.getOrNull(decodeTables(body))?.flatMap(
                  ({ variableStudioReference: used }) =>
                    used === null ||
                    // A fixed version stays as it is.
                    used.referenceVersionId ||
                    (used.referenceDocumentId || documentId) !== documentId
                      ? []
                      : [used.referenceElementId],
                ) ?? null),
        })),
      ),
    { concurrency: 4 },
  );
  const affected = new Set<string>(input.changed);
  const isUser = ({ uses }: (typeof read)[number]) => uses?.some((used) => affected.has(used));
  // One can use another that uses another, in whatever order they are listed.
  for (let known = -1; known !== affected.size;) {
    known = affected.size;
    for (const one of read) if (isUser(one)) affected.add(one.tab.id);
  }
  return {
    users: read.filter(isUser).flatMap(({ tab }) => (tab.elementType === "PARTSTUDIO" ? tab : [])),
    /** It may use one of them, and nobody can tell. */
    unread: read.find(({ uses }) => uses === null)?.tab ?? null,
    assemblies: tabs.filter(({ elementType }) => elementType === "ASSEMBLY"),
  };
});
