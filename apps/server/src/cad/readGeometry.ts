import {
  CadColor,
  NonBlankString,
  type CadShapeSource,
  type OnshapeCall,
  type OnshapeError,
  type OnshapeResponse,
  type OnshapeTooLargeError,
  OnshapeUnavailableError,
  type OnshapeUserId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";

import { OnshapeBridge, unusableAnswer } from "./OnshapeBridge.ts";

/** A part and its assembly can read the same pinned shape together. Keep the fast
 * edges alongside the slow faces until both readers finish. Each reader still
 * decides for itself whether to retry, use a lower detail, or stop. */
export class GeometryCalls extends Context.Service<
  GeometryCalls,
  Effect.Effect<OnshapeBridge["Service"], never, Scope.Scope>
>()("t3/cad/readGeometry/GeometryCalls") {}

export const geometryCalls = Layer.effect(
  GeometryCalls,
  Effect.gen(function* () {
    const bridge = yield* OnshapeBridge;
    // Structural keys include account, version, configuration, detail and format.
    const calls: RcMap.RcMap<OnshapeCall, OnshapeResponse, OnshapeError> = yield* RcMap.make({
      lookup: (call: OnshapeCall) =>
        bridge.call(call).pipe(Effect.tapError(() => RcMap.invalidate(calls, call))),
    });
    return Effect.map(Effect.scope, (scope) =>
      OnshapeBridge.of({
        ...bridge,
        call: Effect.fn("GeometryCalls.call")(function* (call: OnshapeCall) {
          // Abandon a timed-out level or unused edges immediately. Successful
          // answers stay with this shape while its other requests finish.
          const request = yield* Scope.fork(scope);
          return yield* RcMap.get(calls, call).pipe(
            Effect.provideService(Scope.Scope, request),
            Effect.onError(() => Scope.close(request, Exit.void)),
          );
        }),
      }),
    );
  }),
);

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

const ListedPart = Schema.Struct({
  elementId: Schema.String,
  microversionId: Schema.String,
  configurationId: Schema.NullOr(Schema.Literal("")),
  partId: NonBlankString,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  partIdentity: Schema.NullOr(NonBlankString),
  bodyType: Schema.Literals(["solid", "sheet", "wire"]),
});
const decodeIdentities = Schema.decodeUnknownOption(Schema.Array(ListedPart));

/** Unlike the drawable bodies, this must account for every row, including hidden parts and curves. */
export const partIdentities = (body: unknown, elementId: string, microversionId: string) => {
  const parts = decodeIdentities(body);
  if (Option.isNone(parts)) return null;
  const byId = new Map<string, typeof ListedPart.Type>();
  for (const part of parts.value) {
    if (
      part.elementId !== elementId ||
      part.microversionId !== microversionId ||
      byId.has(part.partId)
    )
      return null;
    byId.set(part.partId, part);
  }
  return byId;
};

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
  return yield* unusableAnswer(status);
});

/**
 * How finely round faces are cut into flat ones, best first. Onshape has the named levels ready, though not
 * all of them for every tab: a large imported one can lack FINE for good. By tolerance it works them out
 * for any tab: at most 0.15 rad between two flat ones, and 0.1 mm off the true face.
 */
const BY_TOLERANCE = { angleTolerance: "0.15", chordTolerance: "0.0001" };
const DETAILS = [
  { precomputedLevelOfDetail: "FINE" },
  BY_TOLERANCE,
  { precomputedLevelOfDetail: "MEDIUM" },
  { precomputedLevelOfDetail: "COARSE" },
] as const;
/** Start trying the other levels halfway through the two-minute branch budget. */
const TOLERANCE_WAIT = "1 minute";
/** After the faces are here. Without the edges, lines are worked out from the faces. */
const EDGES_WAIT = "10 seconds";

type Detail = (typeof DETAILS)[number];

const withoutEdges = (cause: OnshapeUnavailableError | OnshapeTooLargeError) =>
  Effect.logWarning("Onshape did not give the edges.", { cause }).pipe(Effect.as(null));

const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
/** Onshape's words for a tab that lacks one level. The same status also means that there is nothing. */
const lacksLevel = (body: unknown) =>
  Option.exists(decodeRefusal(body), ({ message }) => message.includes("level of detail"));

/** Where a source is, and how it is configured, for its paths and queries. */
const addressOf = ({
  documentId,
  elementId,
  microversionId,
  versionId,
  configuration,
}: CadShapeSource) => {
  const at = versionId === null ? `m/${microversionId}` : `v/${versionId}`;
  return {
    tab: `d/${documentId}/${at}/e/${elementId}`,
    configured: configuration === "default" ? {} : { configuration },
  };
};

/**
 * What the parts list adds to the shapes. Worth having, not worth failing for: a part without a color
 * is drawn gray, and one that is not known to be a solid is cut open without an inside.
 */
export const listParts = ({
  bridge,
  accountId,
  source,
}: {
  readonly bridge: OnshapeBridge["Service"];
  readonly accountId: OnshapeUserId;
  readonly source: CadShapeSource;
}) => {
  const { elementId, microversionId, configuration } = source;
  const { tab, configured } = addressOf(source);
  const call = { route: "read", method: "GET", accountId } as const;
  return bridge
    .call({
      ...call,
      path: `/parts/${tab}`,
      ...(configuration !== "default" && { query: configured }),
    })
    .pipe(
      // Refused, there is no list, and that reads as no parts list at all.
      Effect.flatMap(({ body, status }) =>
        decodeParts(body).pipe(Effect.map((parts) => ({ parts, status }))),
      ),
      Effect.map(({ parts, status }) => ({
        identities: status === 200 ? partIdentities(parts, elementId, microversionId) : null,
        parts,
        // A curve has no faces, so nothing is missing without its shape.
        drawable: parts.filter(
          (part) => !Option.exists(decodePartBody(part), ({ bodyType }) => bodyType === "wire"),
        ),
      })),
      Effect.map(({ parts, drawable, identities }) => ({
        identities,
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
          drawable.flatMap((part) =>
            Option.toArray(decodePartBody(part)).map(
              ({ partId, bodyType }) => [partId, bodyType === "solid"] as const,
            ),
          ),
        ),
        drawableCount: drawable.length,
      })),
    );
};

/**
 * The shapes of one Part Studio as Onshape has them, unparsed, for `CadModels`. `shape` is null when Onshape
 * has nothing to draw, and `partsWithoutShape` is how many parts it lists all the same, null when it does not
 * list them either. `edgesJson` is null when Onshape did not give the edges in time. A part from another document can only be read at its version.
 */
export const readGeometry = Effect.fn("readGeometry")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly accountId: OnshapeUserId;
  readonly source: CadShapeSource;
  /** A temporary picture can draw lines from faces and may lack a precomputed level. */
  readonly preview?: boolean;
  /** A hint across versions. A failed tolerance read still tries FINE with edges. */
  readonly fine?: {
    readonly missing: boolean;
    readonly note: (missing: boolean) => Effect.Effect<void>;
  };
  /** Its parts list, from a caller that needs it too. */
  readonly parts?: ReturnType<typeof listParts>;
}) {
  const { bridge, accountId, source, parts = listParts(input) } = input;
  const { elementId } = source;
  const { tab, configured } = addressOf(source);
  const call = { route: "read", method: "GET", accountId } as const;

  const readFaces = Effect.fnUntraced(function* (detail: Detail) {
    const { status, body, bytes } = yield* bridge.call({
      ...call,
      path: `/partstudios/${tab}/gltf`,
      accept: "model/gltf-binary",
      query: {
        ...detail,
        outputSeparateFaceNodes: "true",
        outputFaceAppearances: "true",
        ...configured,
      },
    });
    if (status === 404 && lacksLevel(body)) {
      if (detail === DETAILS[0] && input.fine) yield* input.fine.note(true);
      return "no such level" as const;
    }
    if (status === 400 || status === 404 || bytes?.length === 0) return "nothing" as const;
    if (bytes !== undefined) {
      if (detail === DETAILS[0] && input.fine?.missing) yield* input.fine.note(false);
      return bytes;
    }
    return yield* unusableAnswer(status);
  });
  const readEdges = (detail: Detail) =>
    readBytes(bridge, {
      ...call,
      path: `/partstudios/${tab}/tessellatededges`,
      accept: "application/json",
      query: { ...detail, ...configured },
    }).pipe(
      // Worth having, not worth waiting or failing for: the faces have lines too.
      Effect.catchTags({
        OnshapeUnavailableError: withoutEdges,
        OnshapeTooLargeError: withoutEdges,
      }),
    );
  /** Both at the same detail. Otherwise the edges drift off the faces. */
  const readBoth = Effect.fnUntraced(function* (detail: Detail) {
    // A tab that is too large for the best level is also one whose edges take minutes.
    const edges =
      !input.preview && detail === DETAILS[0] ? yield* Effect.forkScoped(readEdges(detail)) : null;
    const facesGlb = yield* readFaces(detail);
    if (typeof facesGlb === "string") return facesGlb;
    const inTime = edges && (yield* Fiber.join(edges).pipe(Effect.timeoutOption(EDGES_WAIT)));
    return { facesGlb, edgesJson: inTime && Option.getOrNull(inTime) };
  }, Effect.scoped);

  const readLevel = (detail: Detail) =>
    readBoth(detail).pipe(
      Effect.catchTags({
        OnshapeTooLargeError: (error) => Effect.succeed(error),
        OnshapeUnavailableError: (error) => Effect.succeed(error),
      }),
    );

  const best = Effect.gen(function* () {
    let failure: OnshapeTooLargeError | OnshapeUnavailableError | null = null;
    let pending: ReturnType<typeof readLevel> | undefined;
    const levels =
      input.preview || input.fine?.missing
        ? [BY_TOLERANCE, DETAILS[0], ...DETAILS.slice(2)]
        : DETAILS;
    for (const detail of levels) {
      let read = readLevel(detail);
      if (detail === BY_TOLERANCE) {
        // A timeout on the join keeps the original download alive. It can still
        // beat the precomputed levels for this exact version and configuration.
        const original = yield* Effect.forkScoped(
          read.pipe(
            Effect.timeoutOrElse({
              duration: "2 minutes",
              orElse: () => Effect.succeed(new OnshapeUnavailableError({ maybeSent: true })),
            }),
          ),
        );
        const first = yield* Fiber.join(original).pipe(Effect.timeoutOption(TOLERANCE_WAIT));
        if (Option.isNone(first)) {
          pending = Fiber.join(original);
          continue;
        }
        read = Effect.succeed(first.value);
      } else if (pending) {
        // Only faces can cut short another level. Access errors still stop both.
        read = Effect.raceFirst(
          read,
          pending.pipe(
            Effect.filterOrElse(
              (answer) => typeof answer !== "string" && "facesGlb" in answer,
              () => Effect.never,
            ),
          ),
        );
      }
      const answer = yield* read;
      if (answer === "no such level") {
        yield* Effect.logInfo("Onshape lacks a level of detail of a tab.", {
          elementId,
          ...detail,
        });
        continue;
      }
      if (answer === "nothing") {
        if (detail === DETAILS[0]) break;
        continue;
      }
      if ("facesGlb" in answer) return answer;
      failure = answer;
      if (answer._tag === "OnshapeUnavailableError" && detail !== BY_TOLERANCE) break;
    }
    if (pending) {
      const answer = yield* pending;
      if (typeof answer !== "string") {
        if ("facesGlb" in answer) return answer;
        failure ??= answer;
      }
    }
    if (failure !== null) return yield* failure;
    return null;
  }).pipe(Effect.scoped);

  const answer = yield* best;
  if (answer) {
    const { partColors, solidParts, identities } = yield* parts.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Onshape did not list the parts.", { cause }).pipe(
          Effect.as({
            identities: null,
            partColors: new Map<string, CadColor>(),
            solidParts: new Map<string, boolean>(),
          }),
        ),
      ),
    );
    return { shape: { ...answer, partColors, solidParts }, partsWithoutShape: 0, identities };
  }
  // Whether something is missing depends on the list, so without it nobody can tell.
  const partsWithoutShape = yield* parts.pipe(
    Effect.map(({ drawableCount }) => drawableCount),
    Effect.catchTags({
      SchemaError: (cause) =>
        Effect.logWarning("Onshape did not list the parts.", { cause }).pipe(Effect.as(null)),
    }),
  );
  if (partsWithoutShape !== 0)
    yield* Effect.logWarning("Onshape has no shape for a tab that is not known to be empty.", {
      elementId,
      partsWithoutShape,
    });
  return { shape: null, partsWithoutShape, identities: null };
});
