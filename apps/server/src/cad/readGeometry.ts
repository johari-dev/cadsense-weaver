import {
  CadColor,
  type CadShapeSource,
  type OnshapeCall,
  OnshapeUnavailableError,
  type OnshapeUserId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OnshapeBridge } from "./OnshapeBridge.ts";

const PartColor = Schema.Struct({
  partId: Schema.String,
  appearance: Schema.Struct({
    color: Schema.Struct({ red: Schema.Int, green: Schema.Int, blue: Schema.Int }),
    opacity: Schema.Int,
  }),
});
const PartBody = Schema.Struct({ partId: Schema.String, bodyType: Schema.String });
const decodeParts = Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown));
const decodePartColor = Schema.decodeUnknownOption(PartColor);
const decodePartBody = Schema.decodeUnknownOption(PartBody);
const isColor = Schema.is(CadColor);

/**
 * Null when Onshape has nothing to draw: it refuses the request or its answer is empty. Other refusals,
 * such as a timeout, say nothing about the model.
 */
export const readBytes = Effect.fnUntraced(function* (
  bridge: OnshapeBridge["Service"],
  call: OnshapeCall,
) {
  const response = yield* bridge.call(call);
  const { status } = response;
  if (status === 400 || status === 404 || response.bytes?.length === 0) return null;
  if (response.bytes !== undefined) return response.bytes;
  return yield* new OnshapeUnavailableError({ maybeSent: true });
});

/**
 * The shapes of one Part Studio as Onshape has them, unparsed, for `CadModels`. Null when Onshape has
 * nothing to draw. A part from another document can only be read at its version.
 */
export const readGeometry = Effect.fn("readGeometry")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly accountId: OnshapeUserId;
  readonly source: CadShapeSource;
}) {
  const { bridge, accountId, source } = input;
  const { documentId, elementId, microversionId, versionId, configuration } = source;
  const at = versionId === null ? `m/${microversionId}` : `v/${versionId}`;
  const tab = `d/${documentId}/${at}/e/${elementId}`;
  const configured = configuration === "default" ? {} : { configuration };
  const call = { route: "read", method: "GET", accountId } as const;

  /** Faces and edges always share a level of detail. Otherwise the edges drift off the faces. */
  const shapesAt = (detail: "FINE" | "MEDIUM") =>
    Effect.all(
      {
        facesGlb: readBytes(bridge, {
          ...call,
          path: `/partstudios/${tab}/gltf`,
          accept: "model/gltf-binary",
          query: {
            precomputedLevelOfDetail: detail,
            outputSeparateFaceNodes: "true",
            outputFaceAppearances: "true",
            ...configured,
          },
        }),
        edgesJson: readBytes(bridge, {
          ...call,
          path: `/partstudios/${tab}/tessellatededges`,
          accept: "application/json",
          query: { precomputedLevelOfDetail: detail, ...configured },
        }),
      },
      { concurrency: 2 },
    );

  /**
   * What the parts list adds to the shapes. Worth having, not worth failing for: a part without a color
   * is drawn gray, and one that is not known to be a solid is cut open without an inside.
   */
  const partDetails = bridge
    .call({
      ...call,
      path: `/parts/${tab}`,
      ...(configuration !== "default" && { query: configured }),
    })
    .pipe(
      Effect.flatMap(({ status, body }) =>
        status >= 200 && status < 300
          ? decodeParts(body)
          : Effect.fail(new OnshapeUnavailableError({ maybeSent: true })),
      ),
      Effect.map((parts) => ({
        partColors: new Map(
          parts.flatMap((part) => {
            const decoded = decodePartColor(part);
            if (Option.isNone(decoded)) return [];
            const { partId, appearance } = decoded.value;
            const { red, green, blue } = appearance.color;
            const rgba = [red, green, blue, appearance.opacity];
            return isColor(rgba) ? [[partId, rgba] as const] : [];
          }),
        ),
        solidParts: new Map(
          parts.flatMap((part) =>
            Option.toArray(decodePartBody(part)).map(
              ({ partId, bodyType }) => [partId, bodyType === "solid"] as const,
            ),
          ),
        ),
      })),
      Effect.catch((cause) =>
        Effect.logWarning("Onshape did not list the parts.", { cause }).pipe(
          Effect.as({
            partColors: new Map<string, CadColor>(),
            solidParts: new Map<string, boolean>(),
          }),
        ),
      ),
    );

  const { facesGlb, edgesJson } = yield* shapesAt("FINE").pipe(
    Effect.catchTags({ OnshapeTooLargeError: () => shapesAt("MEDIUM") }),
  );
  if (facesGlb === null) {
    yield* Effect.logWarning("Onshape gave no model for a Part Studio.");
    return null;
  }
  return {
    facesGlb,
    // Only the faces can say that there are no parts. With parts, missing edges are an error.
    edgesJson: edgesJson ?? new Uint8Array(),
    ...(yield* partDetails),
  };
});
