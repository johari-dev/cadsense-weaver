import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Of a piece, as in `CadAssemblyPiece.path`. An empty one is the open assembly itself, at its origin. */
const Path = Schema.Array(TrimmedNonEmptyString);
const Vector = Schema.Array(Schema.Finite).check(Schema.isMinLength(3), Schema.isMaxLength(3));

/** A saved pick resolved by the local builder. The part id identifies its solid in the corresponding model. */
export const CadMateCenter = Schema.Struct({
  query: TrimmedNonEmptyString,
  partId: TrimmedNonEmptyString,
  at: Vector,
  z: Vector,
  x: Vector,
});
export type CadMateCenter = typeof CadMateCenter.Type;

/** Both together, because two copies of one group share the ids of what is in it. */
const Named = Schema.Struct({
  /** The copy of the assembly that has it, empty for the open one. */
  owner: Path,
  id: TrimmedNonEmptyString,
});

/** What Onshape says of it, whether it is on or off. `unknown` when Onshape says nothing we know. */
export const CadMateState = Schema.Literals(["ok", "warning", "broken", "unknown"]);
export type CadMateState = typeof CadMateState.Type;

export const CadMateKind = Schema.Literals([
  "fastened",
  "revolute",
  "slider",
  "cylindrical",
  "pin-slot",
  "planar",
  "ball",
  "parallel",
]);
export type CadMateKind = typeof CadMateKind.Type;

const Common = {
  ...Named.fields,
  name: Schema.String,
  /** Switched off by somebody. One can be off and broken. */
  isOff: Schema.Boolean,
  state: CadMateState,
};
/** One side of a mate. */
const MateEnd = Schema.Struct({
  /** A piece that the assembly does not list is possible: a sketch, or a surface. */
  path: Path,
  /** In the open assembly's space, in meters. What turns does so about `z`. Null when that is not known. */
  frame: Schema.NullOr(Schema.Struct({ at: Vector, x: Vector, z: Vector })),
  /** Explicit CENTER on one entity with a constant offset along connector Z in meters. */
  center: Schema.optionalKey(
    Schema.Struct({ query: TrimmedNonEmptyString, offset: Schema.Finite }),
  ),
});

export const CadMateFeature = Schema.Union([
  /** Not whether it has limits: Onshape does not say that here. */
  Schema.TaggedStruct("mate", {
    ...Common,
    kind: CadMateKind,
    ends: Schema.Tuple([MateEnd, MateEnd]),
  }),
  /** Keeps its members as they are to each other. */
  Schema.TaggedStruct("group", { ...Common, members: Schema.Array(Path) }),
  /** Ties the motion of mates together. */
  Schema.TaggedStruct("relation", {
    ...Common,
    kind: Schema.Literals(["gear", "rack-and-pinion", "screw", "linear"]),
    mates: Schema.Array(Named),
    ratio: Schema.NullOr(Schema.Finite),
    /** Meters for each turn. */
    length: Schema.NullOr(Schema.Finite),
    isReversed: Schema.NullOr(Schema.Boolean),
  }),
  /** Of a type that Weaver does not know, or not readable. `names` are the pieces in it, null when not known. */
  Schema.TaggedStruct("other", {
    ...Common,
    type: Schema.String,
    names: Schema.NullOr(Schema.Array(Path)),
  }),
]);
export type CadMateFeature = typeof CadMateFeature.Type;

/**
 * What holds the pieces of an assembly, as Onshape lists it. Nothing is worked out or tried. An empty list
 * means that there is none, and what Onshape did not say is in `notKnown`.
 */
export const CadMates = Schema.Struct({
  features: Schema.Array(CadMateFeature),
  /** Which copies came from which piece. Onshape does not say what holds the copies. */
  patterns: Schema.Array(
    Schema.Struct({
      ...Common,
      from: Schema.Array(Schema.Struct({ seed: Path, copies: Schema.Array(Path) })),
    }),
  ),
  /** Fixed in the open assembly. What is fixed in a group is only so while that one is open itself. */
  fixed: Schema.Array(Path),
  notKnown: Schema.Struct({
    /** Copies of assemblies whose mates or patterns are not all here. */
    owners: Schema.Array(Path),
    /** Pieces of the open assembly that may be fixed. */
    fixed: Schema.Array(Path),
    /** Mates, groups, relations and patterns that Weaver could not read at all. */
    unread: NonNegativeInt,
  }),
});
export type CadMates = typeof CadMates.Type;
