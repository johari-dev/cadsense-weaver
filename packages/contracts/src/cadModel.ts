import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CadBatchId } from "./cadBatch.ts";
import { CadPartialPreview, CadReadyPreview } from "./cadLocalRebuild.ts";
import { CadMilestoneId } from "./cadMilestone.ts";
import { OnshapeElementId, OnshapeFeatureId, OnshapeMicroversionId } from "./cadDocument.ts";

const Vector3 = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
const Bounds = Schema.Struct({ min: Vector3, max: Vector3 });

const Channel = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));
/** sRGB red, green, blue, then opacity. */
export const CadColor = Schema.Tuple([Channel, Channel, Channel, Channel]);
export type CadColor = typeof CadColor.Type;

/** A run of elements in one of the file's arrays, counted in that array's numbers. */
const Range = Schema.Struct({ start: NonNegativeInt, count: NonNegativeInt });

/** Geometry that one or more parts draw. */
export const CadMesh = Schema.Struct({
  /** Into `positions`. The matching normals start at `start / 3 * 4`. */
  positions: Range,
  /** Into `indices`. Index 0 is this mesh's first vertex. */
  indices: Range,
  /** Into `faceEnds`, one per face: where its indices end, counted from the mesh's first index. */
  faces: Range,
  /** Into `edgePoints`. */
  edgePoints: Range,
  /** Into `edgeEnds`, one per edge: where its polyline ends, counted in points from the mesh's first. */
  edges: Range,
  bounds: Bounds,
});
export type CadMesh = typeof CadMesh.Type;

/** One body of the Part Studio, drawn as an instance of a mesh. */
export const CadPart = Schema.Struct({
  partId: Schema.String,
  name: Schema.String,
  /** Into the header's `meshes`. */
  mesh: NonNegativeInt,
  /** Column-major 4x4. Rotation and translation only, so mirrored parts need a mesh of their own. */
  transform: Schema.Array(Schema.Finite).check(Schema.isMinLength(16), Schema.isMaxLength(16)),
  color: CadColor,
  /** Whether the body encloses a volume, unlike a surface. Left out when unknown. */
  isSolid: Schema.optionalKey(Schema.Boolean),
  /** Faces painted differently from the part, by position in `faceIds`. */
  faceColors: Schema.Array(Schema.Struct({ face: NonNegativeInt, color: CadColor })),
  /**
   * Onshape's ids in the mesh's face and edge order. They differ between parts that share a mesh.
   * A feature can name ids that are in no part, because a later feature consumed them.
   * In a `local` model they are this computer's own and change with every rebuild. Onshape does not
   * know them, so never save one in a feature.
   */
  faceIds: Schema.Array(Schema.String),
  edgeIds: Schema.Array(Schema.String),
  /**
   * For each face in `faceIds` order, the features that made it, earliest first; empty when unknown.
   * Made, not last changed: a fillet or cut claims only its new faces, and a copy names its pattern.
   */
  faceFeatureIds: Schema.Array(Schema.Array(OnshapeFeatureId)),
}).check(
  Schema.makeFilter(
    ({ faceIds, faceFeatureIds }) =>
      faceIds.length === faceFeatureIds.length || "Every face needs its own faceFeatureIds entry.",
  ),
);
export type CadPart = typeof CadPart.Type;

/** A typed array in the file: `byteOffset` counts from the end of the header, `length` in numbers. */
const Section = Schema.Struct({ byteOffset: NonNegativeInt, length: NonNegativeInt });

/**
 * File layout, little-endian: ASCII `CADM`, the header's uint32 byte length, this header as UTF-8 JSON
 * padded with spaces to a multiple of 4, then the sections, each 4-byte aligned. Typed arrays can
 * view the sections in place, so a worker can take the ArrayBuffer as a transferable. Units: meters.
 */
export const CadModelHeader = Schema.Struct({
  formatVersion: Schema.Literal(1),
  /** Pinned Onshape queries, in the same transient ids as the mesh. A missing feature is unknown,
   * an empty answer is known. Body creation cannot be inferred from who made individual faces. */
  bodyQueries: Schema.optionalKey(
    Schema.Struct({
      solids: Schema.Array(Schema.String),
      createdBy: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    }),
  ),
  bounds: Bounds,
  meshes: Schema.Array(CadMesh),
  parts: Schema.Array(CadPart),
  sections: Schema.Struct({
    /** Float32 x, y, z in the mesh's own space. */
    positions: Section,
    /** Int16 x, y, z and an unused fourth, normalized. Four keep every vertex 4-byte aligned. */
    normals: Section,
    /** Uint32, three per triangle, with each face's triangles together. */
    indices: Section,
    /** Uint32. */
    faceEnds: Section,
    /** Float32 x, y, z. */
    edgePoints: Section,
    /** Uint32. */
    edgeEnds: Section,
  }),
});
export type CadModelHeader = typeof CadModelHeader.Type;

/**
 * What a thread's copy was read from. The copy and Onshape's shape of it are stored one after the other,
 * and a crash or a full disk between them leaves two that do not belong together.
 */
export const CadModelBase = Schema.Struct({
  elementId: OnshapeElementId,
  microversionId: OnshapeMicroversionId,
});
export type CadModelBase = typeof CadModelBase.Type;

/** Whoever asks says which copy they have, null for a part that was started here, and gets no other's. */
const SyncedSource = Schema.TaggedStruct("synced", { base: Schema.NullOr(CadModelBase) });
const BatchSource = Schema.TaggedStruct("batch", { batchId: CadBatchId });
const modelId = TrimmedNonEmptyString;
export const CadPreviewModel = Schema.Union([CadReadyPreview, CadPartialPreview]);
export type CadPreviewModel = typeof CadPreviewModel.Type;
const LocalSource = Schema.TaggedStruct("local", {
  draftRevision: NonNegativeInt,
  modelId,
  /** The draft tile can show what Onshape built. Its bytes are read with the batch source. */
  preview: Schema.optionalKey(CadPreviewModel),
});
const MilestoneSource = Schema.TaggedStruct("milestone", { milestoneId: CadMilestoneId, modelId });

/**
 * Which of a thread's models: the local copy as last synced, what a batch rebuilt on its branch, or
 * what this computer rebuilt and Onshape has not seen: the draft (see `CadLocalRebuild`), or the
 * milestone last given to `rebuildMilestone`. The same edits can come out as another shape the next
 * time, so those two are asked for by the `modelId` of the result that tells what is in them.
 */
export const CadModelSource = Schema.Union([
  SyncedSource,
  BatchSource,
  LocalSource,
  MilestoneSource,
]);
export type CadModelSource = typeof CadModelSource.Type;

const fileFields = {
  /** Names the content: the same id always means the same bytes. */
  modelId,
  relativeUrl: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
};

/** Where to download a shape Onshape built. */
export const CadOnshapeModelFile = Schema.Struct({
  ...fileFields,
  source: Schema.Union([SyncedSource, BatchSource]),
  /** Of the main workspace or the batch's branch, as `source` says. */
  microversionId: OnshapeMicroversionId,
});
export type CadOnshapeModelFile = typeof CadOnshapeModelFile.Type;

/** Where to download a model file. The bytes never pass through the RPC socket. */
export const CadModelFile = Schema.Union([
  CadOnshapeModelFile,
  Schema.Struct({ ...fileFields, source: Schema.Union([LocalSource, MilestoneSource]) }),
]);
export type CadModelFile = typeof CadModelFile.Type;

/** The thread's assembly, with every piece that had a shape by then. The bytes are a model file as well. */
export const CadAssemblyModelFile = Schema.Struct({
  ...fileFields,
  source: Schema.TaggedStruct("assembly", { draftModelId: Schema.optionalKey(modelId) }),
});
export type CadAssemblyModelFile = typeof CadAssemblyModelFile.Type;
