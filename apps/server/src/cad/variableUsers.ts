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

import type { OnshapeBridge } from "./OnshapeBridge.ts";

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

/** The tables of this document that a tab's answer names, or null when it does not say. */
const usesIn = (body: unknown, documentId: string): ReadonlyArray<string> | null => {
  const tables = Option.getOrNull(decodeTables(body));
  if (tables === null) return null;
  const references = tables.flatMap(({ variableStudioReference }) => variableStudioReference ?? []);
  // One table is the tab's own. Another without a name may come from anywhere.
  if (tables.length - references.length > 1) return null;
  return references.flatMap((used) =>
    // A fixed version stays as it is.
    used.referenceVersionId || (used.referenceDocumentId || documentId) !== documentId
      ? []
      : used.referenceElementId,
  );
};

type Uses = ReadonlyArray<{
  readonly tab: Tab;
  /** The Variable Studios it uses, or null when Onshape does not say. */
  readonly uses: ReadonlyArray<string> | null;
}>;

/**
 * Every tab of the document, and which Variable Studios the others use. One read for each of them, but
 * none for `tables`, which are known to use no other.
 */
export const readUses = Effect.fn("readUses")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly source: Pick<CadPartStudioRef, "documentId" | "elementId">;
  readonly accountId: OnshapeUserId;
  readonly workspaceId: OnshapeWorkspaceId;
  readonly microversionId: OnshapeMicroversionId;
  readonly tables: ReadonlyArray<OnshapeElementId>;
}) {
  const { bridge, accountId, workspaceId, microversionId } = input;
  const { documentId, elementId } = input.source;
  const get = (path: string, query?: Readonly<Record<string, string>>) =>
    bridge.call({ route: "read", method: "GET", path, accountId, ...(query && { query }) });

  const listed = yield* get(`/documents/d/${documentId}/m/${microversionId}/elements`);
  const tabs = yield* decodeTabs(listed.body).pipe(
    Effect.catchTags({
      SchemaError: () => Effect.fail(new OnshapeUnavailableError({ maybeSent: true })),
    }),
  );
  const uses: Uses = yield* Effect.forEach(
    tabs.filter(
      ({ id, elementType }) =>
        id !== elementId &&
        !input.tables.includes(id) &&
        (elementType === "PARTSTUDIO" || elementType === "VARIABLESTUDIO"),
    ),
    (tab) =>
      get(`/variables/d/${documentId}/w/${workspaceId}/e/${tab.id}/variables`, {
        includeValuesAndReferencedVariables: "true",
      }).pipe(
        Effect.map(({ status, body }) => ({
          tab,
          uses: status === 200 ? usesIn(body, documentId) : null,
        })),
      ),
    { concurrency: 4 },
  );
  return { tabs, uses };
});

/**
 * The other Part Studios that use one of these Variable Studios, directly or through another one. A
 * version of a tab says nothing about it: Onshape gives every tab a new one with every change.
 */
export const usersOf = (others: Uses, changed: ReadonlyArray<OnshapeElementId>) => {
  const affected = new Set<string>(changed);
  const isUser = ({ uses }: Uses[number]) => uses?.some((used) => affected.has(used));
  // One can use another that uses another, in whatever order they are listed.
  for (let known = -1; known !== affected.size;) {
    known = affected.size;
    for (const one of others) if (isUser(one)) affected.add(one.tab.id);
  }
  return {
    users: others
      .filter(isUser)
      .flatMap(({ tab }) => (tab.elementType === "PARTSTUDIO" ? tab : [])),
    /** It may use one of them, and nobody can tell. */
    unread: others.find(({ uses }) => uses === null)?.tab ?? null,
  };
};
