import type { GeometryReuse } from "../geometry/Reuse.ts";
import { emptyGeometry, type Entity, type Frame, type GeometryState } from "../geometry/Model.ts";
import type { Oc, Shape, ShapeSet } from "../geometry/occt.ts";
import type { SketchPlane } from "../geometry/Sketch.ts";
import type { SketchMove } from "../geometry/SketchSolver.ts";
import type { NamedOperations } from "../geometry/Query.ts";
import { FsMap, FsTagged, keyOf, untag, type FsValue } from "./Value.ts";

/** Inputs that can differ after inserting or changing leading variable assignments. */
export class TableReads {
  readonly variables = new Set<string>();
  readonly order = new Set<string>();
  all = false;
}

// Numeric equality in FeatureScript folds signed zero. A replay must also
// preserve its sign, tags, and map keys. Never reuse a box or closure.
export function identical(a: FsValue, b: FsValue): boolean {
  if (a instanceof FsTagged)
    return b instanceof FsTagged && a.tag === b.tag && identical(a.value, b.value);
  if (a instanceof FsMap) {
    if (!(b instanceof FsMap) || a.size !== b.size) return false;
    const entries = b.entries();
    return a
      .entries()
      .every(([k, v], i) => identical(k, entries[i]![0]) && identical(v, entries[i]![1]));
  }
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => identical(v, b[i]));
  return typeof a !== "object" && Object.is(a, b);
}

/** The part of a context that `@abortFeature` rolls back. Immutable, so a snapshot is a reference. */
export interface ContextState {
  /** Variable name to `{ value, description }`. */
  readonly variables: FsMap;
  /** Query variable name to `{ value, description }`; a separate namespace from `variables`. */
  readonly queryVariables: FsMap;
  readonly geometry: GeometryState;
  /** The id (untagged) of the last operation that succeeded, for `lastOperationId`. */
  readonly lastOperation: FsValue;
  /** Entity id to the id of the last operation that created or changed its shape. */
  readonly modifiedBy: ReadonlyMap<string, FsValue>;
  /** Operations that ran, by `keyOf` their id: which builtin and its definition. */
  readonly operations: ReadonlyMap<string, OperationRecord>;
  /** Resolved in the live pattern instance, until the operation is recorded or rolled back. */
  readonly booleanInputs?: OperationRecord["booleanInputs"];
  /** The feature pattern instances now running, outermost first. */
  readonly patternInstances: readonly PatternInstance[];
  /** Curves by themselves whose way isn't known, as they were made of a part's edges. */
  readonly unknownWays: ReadonlySet<string>;
  /** Faces on which a position could count from the other side, like the wall of a full turn. */
  readonly unsureFaces: ReadonlySet<string>;
  /** Operations, by `keyOf` their id, whose definition hangs on the way of an edge. */
  readonly unsureOperations: ReadonlySet<string>;
  /** The ids of everything that was moved after it was made. */
  readonly moved: ReadonlySet<string>;
  /** Each solved sketch's plane, and the shapes of what it drew. */
  readonly sketches: readonly {
    readonly plane: SketchPlane;
    readonly drawn: ShapeSet<true>;
    readonly moves: readonly SketchMove[];
  }[];
}

/** One instance of a feature pattern, while the pattern runs its features again under `id`. */
export interface PatternInstance {
  readonly id: readonly string[];
  /** Where the instance puts them: std's `Transform`, rows of its linear part and meters. */
  readonly transform: Placement;
}
export interface Placement {
  readonly linear: readonly (readonly [number, number, number])[];
  readonly translation: readonly [number, number, number];
}

/**
 * An operation that ran: the `op*` builtin, the definition it was given, and the geometry it was
 * given it in (its queries resolve there, as they did when it ran).
 */
export interface OperationRecord {
  readonly id: readonly string[];
  readonly builtin: string;
  readonly definition: FsValue;
  readonly before: GeometryState;
  readonly booleanInputs?: {
    readonly tools: readonly string[];
    readonly targets: readonly string[];
  };
}

/**
 * The operations recorded by the time a geometry state was reached, so queries (which only see
 * the state) can tell what made an entity.
 */
const operationsAt = new WeakMap<GeometryState, ReadonlyMap<string, OperationRecord>>();
/** Whether operation `id` had run by the time `state` was reached. */
export const hasRun = (state: GeometryState, id: FsValue): boolean =>
  operationsAt.get(state)?.has(keyOf(untag(id))) === true;

/** The geometry operation `id` started from, or undefined if it hadn't run by `state`. */
export const stateBefore = (
  state: GeometryState,
  id: readonly string[],
): GeometryState | undefined => operationsAt.get(state)?.get(keyOf(id))?.before;

/** The geometry operation `id` left behind, or undefined if it hadn't run by `state`. */
export function stateAfter(state: GeometryState, id: readonly string[]): GeometryState | undefined {
  const key = keyOf(id);
  let after: GeometryState | undefined;
  for (
    let step = lineages.get(state);
    step && operationsAt.get(step.state)?.has(key);
    step = step.previous ?? undefined
  )
    after = step.state;
  return after;
}

/**
 * The operation that made an entity created by `createdBy`: the recorded operation whose id is
 * the longest prefix of it (a pattern's copies are created by its id plus an instance name).
 * Undefined when no operation of this run made it (a sketch, a STEP base, a picked point).
 */
export function creatorOf(
  state: GeometryState,
  createdBy: readonly string[],
): OperationRecord | undefined {
  const operations = operationsAt.get(state);
  for (let n = createdBy.length; n > 0; n--) {
    const found = operations?.get(keyOf(createdBy.slice(0, n)));
    if (found) return found;
  }
  return undefined;
}

/** Operations that make points and planes, which no other operation changes. */
const APART = new Set(["opPoint", "opPlane", "opMateConnector"]);
/**
 * Operations that rebuild a solid from its changed faces. The faces go on, but the edges and
 * vertices around them come back as new ones the operation made.
 */
const EDITS_FACES = new Set([
  "opDeleteFace",
  "opDraft",
  "opFullRoundFillet",
  "opModifyFillet",
  "opMoveFace",
  "opOffsetFace",
  "opReplaceFace",
  "opShell",
]);

const sameId = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((part, i) => part === b[i]);

const OK_STATUS = FsMap.fromEntries([["statusType", "OK"]]);

/**
 * A geometry state and the states its context went through to reach it, newest first. Each
 * geometry change (one or more per operation) is a step; a rolled-back feature's steps aren't in
 * the lineage of the state it rolls back to. Identity tracking reads it to tell a deleted entity
 * from a split or merged one.
 */
/** A `FeatureScriptVersionNumber` value's place in its enum; anything else sorts as newest. */
export const versionOrder = (version: FsValue): number =>
  version instanceof FsTagged && typeof version.value === "string"
    ? (version.tag.ordinals.get(version.value) ?? Number.POSITIVE_INFINITY)
    : Number.POSITIVE_INFINITY;

export interface Lineage {
  readonly state: GeometryState;
  readonly previous: Lineage | null;
  /** Steps since the context was created; `lastOperationId` reports it. */
  readonly index: number;
}
const lineages = new WeakMap<GeometryState, Lineage>([
  [emptyGeometry, { state: emptyGeometry, previous: null, index: 0 }],
]);
/** How a context reached `state`, or undefined for a state no context holds. */
export const lineageOf = (state: GeometryState): Lineage | undefined => lineages.get(state);

/** Whether `id` is `prefix` or continues it. */
const under = (id: readonly string[], prefix: readonly string[]) =>
  sameId(id.slice(0, prefix.length), prefix);

/**
 * What a FeatureScript `Context` holds: variables, feature status, and (later) geometry.
 * FeatureScript sees it as an opaque builtin value.
 */
export class ModelContext {
  /** The `FeatureScriptVersionNumber` enum value the context was created with. */
  readonly version: FsValue;
  private state: ContextState = {
    variables: FsMap.empty,
    queryVariables: FsMap.empty,
    geometry: emptyGeometry,
    lastOperation: undefined,
    modifiedBy: new Map(),
    operations: new Map(),
    patternInstances: [],
    unknownWays: new Set(),
    unsureFaces: new Set(),
    unsureOperations: new Set(),
    moved: new Set(),
    sketches: [],
  };
  /** The geometry kernel, or null when the runtime was created without one. */
  readonly oc: Oc | null;
  /** Feature id to status map. Kept across rollback, so a failed feature keeps its error. */
  private readonly statuses = new Map<string, FsMap>();
  /**
   * Open features by token, innermost last, each with the version it runs at: its parent's, or
   * lower when its definition holds it back with `asVersion`.
   */
  private readonly transactions = new Map<
    number,
    { readonly id: string; readonly state: ContextState; readonly version: FsValue }
  >();
  private nextToken = 1;
  /** Every feature pattern instance entered so far. */
  private readonly instancesRun: (readonly string[])[] = [];
  /**
   * Set while replaying a Part Studio, whose result must be Onshape's: what isn't known to match
   * then stops the feature, where a custom feature's preview takes the likeliest answer.
   */
  exact = false;
  /** Trial runs for ambiguous picks can read other variables. They share the recorder. */
  tableReads: TableReads | undefined;
  /** Only while a studio runs a feature. Forks for trial runs always build from scratch. */
  rebuilding: GeometryReuse | undefined;
  /** Only while replaying a feature or checking one of its saved picks. */
  acceptsOutline: ((name: string, outline: string | undefined) => boolean) | undefined;
  /** Picks of the replayed feature now running that have found something (see `picked`). */
  private readonly found = new Set<string>();
  /**
   * What the running feature asked the way of, though Onshape's isn't known: edges of parts,
   * surfaces and sketch regions, and round axes. {@link turned} are the ones taken the other way
   * round this time, to see if the feature comes out the same (see `checkWays`). True for what a pick
   * asked.
   */
  readonly waysAsked = new Map<string, boolean>();
  turned: ReadonlySet<string> = new Set();
  /** Id of the most recently started top-level feature. */
  lastActiveId: FsValue = [];
  /** Feature, subfeature and sketch ids by the order they first started, for `valuesSortedById`. */
  private readonly started = new Map<string, number>();

  constructor(version: FsValue, oc: Oc | null) {
    this.version = version;
    this.oc = oc;
  }

  /**
   * A context that goes on from here on its own, between features: nothing that runs in either one
   * shows in the other. The geometry is shared, which is safe because no state of it ever changes.
   */
  fork(): ModelContext {
    const fork = new ModelContext(this.version, this.oc);
    fork.state = this.state;
    fork.exact = this.exact;
    fork.tableReads = this.tableReads;
    fork.acceptsOutline = this.acceptsOutline;
    fork.copyRecords(this);
    return fork;
  }

  private copyRecords(from: ModelContext) {
    this.lastActiveId = from.lastActiveId;
    this.nextToken = from.nextToken;
    this.instancesRun.length = 0;
    this.instancesRun.push(...from.instancesRun);
    this.statuses.clear();
    this.started.clear();
    for (const [id, status] of from.statuses) this.statuses.set(id, status);
    for (const [id, order] of from.started) this.started.set(id, order);
  }

  /** Even a status message or the order in which operations ran can
   * determine what a later custom feature builds. */
  sameRecords(other: ModelContext) {
    if (
      this.patternInstances !== other.patternInstances ||
      this.statuses.size !== other.statuses.size ||
      this.started.size !== other.started.size ||
      !identical(this.instancesRun, other.instancesRun) ||
      !identical(this.lastActiveId, other.lastActiveId) ||
      !identical(this.lastOperation, other.lastOperation) ||
      !identical(this.state.variables, other.state.variables) ||
      !identical(this.state.queryVariables, other.state.queryVariables)
    )
      return false;
    for (const [id, order] of this.started) if (other.started.get(id) !== order) return false;
    for (const [id, status] of this.statuses)
      if (!identical(status, other.statuses.get(id))) return false;
    return true;
  }

  /** Reuse only when every input other than the variable table and start
   * order is still shared. In particular this includes all query history,
   * sketches, planes, and even bodies that no pick found the first time. */
  keepAfterTableEdit(before: ModelContext, after: ModelContext, reads: TableReads): boolean {
    if (reads.all || after.state.variables !== before.state.variables) return false;
    for (const name of reads.variables)
      if (!identical(this.state.variables.getField(name), before.state.variables.getField(name)))
        return false;
    for (const key of Object.keys(before.state) as (keyof ContextState)[])
      if (key !== "variables" && key !== "geometry" && this.state[key] !== before.state[key])
        return false;
    // The first variable rounds the next id up to the feature range. Two
    // such snapshots can differ only by the wrapper around the same maps.
    const a = this.geometry,
      b = before.geometry;
    if (
      a !== b &&
      (a.next !== b.next ||
        a.entities !== b.entities ||
        a.origins !== b.origins ||
        a.lineage !== b.lineage ||
        a.continued !== b.continued ||
        lineageOf(a)?.previous !== lineageOf(b)?.previous)
    )
      return false;
    if (
      this.statuses.size !== before.statuses.size ||
      this.instancesRun.length !== before.instancesRun.length ||
      this.instancesRun.some((id, i) => id !== before.instancesRun[i])
    )
      return false;
    for (const [key, status] of this.statuses)
      if (before.statuses.get(key) !== status) return false;

    // Patterns use relative start order. Inserting table rows can shift a
    // whole group without changing its order or which ids have started.
    const offset = this.started.size - before.started.size;
    for (const key of reads.order) {
      const was = before.started.get(key);
      if (this.started.get(key) !== (was === undefined ? undefined : was + offset)) return false;
    }

    this.state = { ...after.state, variables: this.state.variables };
    this.nextToken += after.nextToken - before.nextToken;
    if (after.lastActiveId !== before.lastActiveId) this.lastActiveId = after.lastActiveId;
    for (const [key, order] of after.started)
      if (order >= before.started.size) this.started.set(key, order + offset);
    this.statuses.clear();
    for (const [id, status] of after.statuses) this.statuses.set(id, status);
    this.instancesRun.push(...after.instancesRun.slice(before.instancesRun.length));
    return true;
  }

  get geometry(): GeometryState {
    return this.state.geometry;
  }
  set geometry(geometry: GeometryState) {
    // A state seen before (a rollback) keeps the lineage and operations it had.
    if (!operationsAt.has(geometry)) operationsAt.set(geometry, this.state.operations);
    if (!lineages.has(geometry)) {
      const previous = lineages.get(this.state.geometry) ?? null;
      lineages.set(geometry, { state: geometry, previous, index: (previous?.index ?? 0) + 1 });
    }
    this.state = { ...this.state, geometry };
  }

  /** The version the innermost open feature runs at; std's version checks read it. */
  get activeVersion(): FsValue {
    return [...this.transactions.values()].at(-1)?.version ?? this.version;
  }

  /**
   * Starts a feature or operation; `abort` restores the context to this point. A definition's
   * `asVersion` holds it (and its subfeatures) back to that version, never forward.
   */
  start(id: FsValue, asVersion?: FsValue): number {
    const token = this.nextToken++;
    const key = keyOf(untag(id));
    const parent = this.activeVersion;
    const version =
      asVersion !== undefined && versionOrder(asVersion) < versionOrder(parent)
        ? asVersion
        : parent;
    this.transactions.set(token, { id: key, state: this.state, version });
    this.noteStart(id);
    if ((untag(id) as readonly FsValue[]).length === 1) this.lastActiveId = id;
    return token;
  }
  /**
   * Finishes a feature, by token or (when std passes an empty token) by its id, and any feature
   * still open inside it.
   */
  end(token: number | null, id: FsValue) {
    const found = this.find(token, id);
    if (found === undefined) return;
    // setFeaturePatternInstanceData scopes a transform to the parent.
    // Finishing it drops outstanding transforms but keeps outer instances.
    const { patternInstances } = this.transactions.get(found)!.state;
    if (this.patternInstances !== patternInstances)
      this.state = { ...this.state, patternInstances };
    this.closeFrom(found);
  }
  /**
   * Rolls back a feature's changes, with any feature still open inside it, so a child's held-back
   * version ends with it. Its status (and error) stays.
   */
  abort(token: number | null, id: FsValue) {
    const found = this.find(token, id);
    if (found === undefined) return;
    this.state = this.transactions.get(found)!.state;
    this.closeFrom(found);
  }
  /** Closes the transaction `token` and every one opened after it (they nest inside it). */
  private closeFrom(token: number) {
    let closing = false;
    // Deleting from a Map while iterating it is safe; later keys are still visited.
    for (const key of this.transactions.keys()) {
      closing ||= key === token;
      if (closing) this.transactions.delete(key);
    }
  }
  /** Counts `id` as started: a feature, or a sketch, which std draws without starting a feature. */
  noteStart(id: FsValue) {
    const key = keyOf(untag(id));
    this.tableReads?.order.add(key);
    if (!this.started.has(key)) this.started.set(key, this.started.size);
  }
  /** When `id` first started, counting from 0, or undefined if it never has. */
  startOrder(id: FsValue): number | undefined {
    const key = keyOf(untag(id));
    this.tableReads?.order.add(key);
    return this.started.get(key);
  }
  /** The feature pattern instances now running, outermost first. */
  get patternInstances(): readonly PatternInstance[] {
    return this.state.patternInstances;
  }
  enterPatternInstance(instance: PatternInstance) {
    this.instancesRun.push(instance.id);
    this.state = { ...this.state, patternInstances: [...this.patternInstances, instance] };
  }
  /** Includes instances whose operations were rolled back by the pattern. */
  instancesOf(featureId: string): readonly (readonly string[])[] {
    return this.instancesRun.filter(([id]) => id === featureId);
  }
  /** Whether operation `id` ran inside a feature pattern's instance, which may move what it made. */
  isPatternInstance(id: readonly string[]): boolean {
    return this.instancesRun.some((instance) => under(id, instance));
  }
  /** The record of operation `id`, or undefined when it hasn't run. */
  operation(id: readonly string[]): OperationRecord | undefined {
    return this.state.operations.get(keyOf(id));
  }
  /** All operations that ran, by `keyOf` their id. */
  get operations(): ReadonlyMap<string, OperationRecord> {
    return this.state.operations;
  }
  /** Every solved sketch, in the order they were drawn. */
  get sketches(): ContextState["sketches"] {
    return this.state.sketches;
  }
  /** Whether an operation got something that hangs on the way of an edge, like a full turn's axis. */
  isUnsureOperation(id: readonly string[]): boolean {
    return this.state.unsureOperations.has(keyOf(id));
  }
  noteUnsureOperations(keys: readonly string[]) {
    if (keys.length)
      this.state = {
        ...this.state,
        unsureOperations: new Set([...this.state.unsureOperations, ...keys]),
      };
  }
  /** Notes that `bodies` and all they have are moved, by a pattern's instance too. */
  noteMoved(bodies: readonly Entity[]) {
    const ids = new Set(bodies.map(({ id }) => id));
    this.noteMovedParts(
      [...this.geometry.entities.values()].filter(({ id, body }) => ids.has(id) || ids.has(body)),
    );
  }
  /** Notes that just these entities are moved, like a wall by itself. */
  noteMovedParts(parts: readonly Entity[]) {
    this.state = {
      ...this.state,
      moved: new Set([...this.state.moved, ...parts.map(({ id }) => id)]),
    };
  }
  /**
   * Whether an entity, or anything it was made of, was moved since it was made: what made it then
   * doesn't tell where it is or which way it runs.
   */
  wasMoved(id: string): boolean {
    const { lineage, origins } = this.geometry;
    const queue = [id];
    const seen = new Set<string>();
    for (const next of queue) {
      if (seen.has(next)) continue;
      seen.add(next);
      if (this.state.moved.has(next)) return true;
      queue.push(
        ...(lineage.get(next) ?? []),
        ...(origins.get(next) ?? []).flatMap(({ from }) => from),
      );
    }
    return false;
  }
  /**
   * Whether to take something the other way round, whose way Onshape's kernel decides. `inPick` says a
   * feature's pick asks, where a query can make anything hang on several at once.
   */
  isTurned(id: string, inPick = false): boolean {
    if (this.exact) this.waysAsked.set(id, inPick || this.waysAsked.get(id) === true);
    return this.turned.has(id);
  }
  /**
   * An edge's shape, running the way to take it. Only a curve by itself is known to run the way it
   * was made, but for an arc drawn clockwise; any other goes the way its kernel has it, and
   * OpenCascade's isn't Onshape's.
   */
  oriented(edge: Entity, inPick = false): Shape {
    return !this.knowsWay(edge) && this.isTurned(edge.id, inPick)
      ? edge.shape.Reversed()
      : edge.shape;
  }
  knowsWay({ id, bodyType }: Entity): boolean {
    if (bodyType !== "WIRE") return false;
    // A copy runs like what it's a copy of.
    return !this.comesFrom(id, this.state.unknownWays);
  }
  /** Whether positions on a face, as fractions of it, are known to count from where Onshape's do. */
  knowsPositions({ id }: Entity): boolean {
    return !this.exact || !this.comesFrom(id, this.state.unsureFaces);
  }
  noteUnsureFaces(ids: readonly string[]) {
    if (ids.length)
      this.state = { ...this.state, unsureFaces: new Set([...this.state.unsureFaces, ...ids]) };
  }
  /** Whether `id`, or anything it's a copy or piece of, is among `some`. */
  private comesFrom(id: string, some: ReadonlySet<string>): boolean {
    if (some.size === 0) return false;
    const from = new Set([id]);
    for (const one of from)
      for (const source of this.geometry.lineage.get(one) ?? []) from.add(source);
    return [...from].some((one) => some.has(one));
  }
  /** A mate connector's axes: with their other way, if it's on an edge that could run either way. */
  frameOf({ body, frame }: Entity): Frame | undefined {
    return frame?.other && this.isTurned(body) ? { ...frame, ...frame.other } : frame;
  }
  /** Notes curves that run either way, going by the edges they were made of. */
  noteUnknownWays(ids: readonly string[]) {
    if (ids.length)
      this.state = {
        ...this.state,
        unknownWays: new Set([...this.state.unknownWays, ...ids]),
      };
  }
  /** The same for all curves of the new `bodies`, unless every edge they come `from` is known. */
  noteMadeOf(bodies: readonly string[], from: readonly Entity[] = []) {
    if (from.length && from.every((edge) => this.knowsWay(edge))) return;
    this.noteUnknownWays(
      [...this.geometry.entities.values()]
        .filter(({ type, body }) => type === "EDGE" && bodies.includes(body))
        .map(({ id }) => id),
    );
  }
  /** Leaves the instance `id` and any inside it. */
  leavePatternInstance(id: readonly string[]) {
    const at = this.patternInstances.findIndex((instance) => sameId(instance.id, id));
    if (at >= 0)
      this.state = { ...this.state, patternInstances: this.patternInstances.slice(0, at) };
  }
  /** Records what a just-solved sketch drew, and on which plane. */
  addSketch(plane: SketchPlane, drawn: ShapeSet<true>, moves: readonly SketchMove[]) {
    this.state = { ...this.state, sketches: [...this.state.sketches, { plane, drawn, moves }] };
  }
  /** The plane of the sketch that drew exactly `shape`; not of a copy, or once it has moved. */
  sketchPlane(shape: Shape): SketchPlane | undefined {
    return this.state.sketches.findLast(({ drawn }) => drawn.has(shape))?.plane;
  }
  /** Starts another replayed feature, whose picks haven't found anything yet. */
  startPicks() {
    this.found.clear();
    this.waysAsked.clear();
  }
  /**
   * Whether a replayed feature's pick may be used as it is: it finds something, or it did when this
   * feature (this repeat of it, in a pattern) first used it and the feature has since changed that.
   */
  picked(pick: string, found: boolean): boolean {
    const key = [...this.patternInstances.map(({ id }) => id.join(".")), pick].join(" ");
    if (found) this.found.add(key);
    return this.found.has(key);
  }
  /**
   * The feature an id means inside a pattern instance. Features run there under the instance's id,
   * so they name every other feature under it too; one the pattern doesn't repeat is the original,
   * or its repeat in a pattern around this one.
   */
  locate(id: readonly string[]): readonly string[] {
    let found = id;
    for (const { id: instance } of this.patternInstances.toReversed()) {
      if (found.length <= instance.length || !sameId(found.slice(0, instance.length), instance))
        continue;
      if (this.startOrder(found.slice(0, instance.length + 1)) !== undefined) break;
      const around = this.patternInstances.findLast(
        (other) =>
          other.id.length < instance.length && sameId(instance.slice(0, other.id.length), other.id),
      );
      found = [...(around?.id ?? []), ...found.slice(instance.length)];
    }
    return found;
  }
  /**
   * The operations an id in a replayed feature's pick names. Onshape files what an operation makes
   * under its id plus its own name: `makeId("Plate") + "opExtrude"` is the operation `Plate` here.
   */
  named(id: readonly string[]): NamedOperations {
    const shorter = id.slice(0, -1);
    const own = this.operation(shorter)?.builtin === id.at(-1);
    const named = own ? shorter : id;
    // A feature a pattern runs again is under the instance's id.
    const instance = this.instancesRun.filter((one) => under(id, one) && one.length < id.length);
    const depth = Math.max(0, ...instance.map((one) => one.length)) + 1;
    const ofFeature = [...this.state.operations.values()].filter((other) =>
      under(other.id, id.slice(0, depth)),
    );
    const covered = ofFeature.filter((other) =>
      own ? sameId(other.id, named) : under(other.id, named),
    );
    // The origin, a plane or a mate connector isn't part of any solid.
    const apart = covered.every(({ builtin }) => APART.has(builtin));
    const all = [...this.state.operations.values()];
    const since = covered.length ? all.slice(all.indexOf(covered[0]!)) : [];
    const now = this.geometry;
    return {
      id: named,
      partly: covered.length < ofFeature.length,
      losesEdges: !apart && since.some(({ builtin }) => EDITS_FACES.has(builtin)),
      builtins: covered.map(({ builtin, definition }) => {
        const fields = untag(definition);
        if (builtin !== "opBoolean" || !(fields instanceof FsMap)) return builtin;
        const type = String(untag(fields.getField("operationType")));
        return type === "UNION" ? "union" : type === "SUBTRACTION" ? "cut" : "common";
      }),
      // Only worked out when asked: it goes through everything there was.
      get madeParts() {
        return covered.some((one) => {
          const after = all[all.indexOf(one) + 1]?.before ?? now;
          return [...after.entities.values()].some(
            ({ type, createdBy, alsoCreatedBy = [] }) =>
              type === "BODY" &&
              [createdBy, ...alsoCreatedBy].some((maker) => under(maker, one.id)),
          );
        });
      },
    };
  }

  private find(token: number | null, id: FsValue): number | undefined {
    if (token !== null) return this.transactions.has(token) ? token : undefined;
    const key = keyOf(untag(id));
    return [...this.transactions].toReversed().find(([, t]) => t.id === key)?.[0];
  }

  getVariable(name: string): FsValue {
    this.tableReads?.variables.add(name);
    const entry = this.state.variables.getField(name);
    return entry instanceof FsMap ? entry.getField("value") : undefined;
  }
  hasVariable(name: string) {
    this.tableReads?.variables.add(name);
    return this.state.variables.getField(name) !== undefined;
  }
  /** Forgets a variable, so that reading it fails. */
  unset(name: string) {
    if (this.state.variables.getField(name) === undefined) return;
    const variables = this.state.variables.set(name, undefined);
    this.state = { ...this.state, variables };
  }
  setVariable(name: string, value: FsValue, description: FsValue) {
    this.state = {
      ...this.state,
      variables: this.state.variables.set(
        name,
        FsMap.fromEntries([
          ["value", value],
          ["description", description],
        ]),
      ),
    };
  }
  /**
   * Everything an operation can change (geometry and operation records), to put back with
   * `restore` when the operation fails partway. Immutable, so a reference is a snapshot.
   */
  snapshot(): ContextState {
    return this.state;
  }
  restore(snapshot: ContextState) {
    this.state = snapshot;
  }
  /** Undoes a top-level feature that stopped partway, with everything still open inside it. */
  undoFeature(snapshot: ContextState, original?: ModelContext) {
    // A stopped saved feature's status is untrusted too. Retaining it
    // would let the next feature read an arbitrary direction.
    if (original) this.copyRecords(original);
    this.state = snapshot;
    this.transactions.clear();
  }

  /** Save the actual selection. Repeating the query after a pattern has ended can find other bodies. */
  recordBooleanInputs(tools: readonly Entity[], targets: readonly Entity[]) {
    const ids = (bodies: readonly Entity[]) => bodies.map(({ id }) => id);
    this.state = { ...this.state, booleanInputs: { tools: ids(tools), targets: ids(targets) } };
  }

  /**
   * Records a successful operation (an `op*` builtin) with `id`, given the geometry before it:
   * it's the last operation now, and the last to modify every entity it added or whose shape it
   * changed. Rolled back with the feature that ran it.
   */
  recordOperation(id: FsValue, before: GeometryState, builtin: string, definition: FsValue) {
    // One that changed nothing gets a state of its own: what ran up to `before` doesn't include it.
    if (this.state.geometry === before) this.geometry = { ...before };
    const after = this.state.geometry;
    const operation = untag(id);
    const modifiedBy = new Map<string, FsValue>();
    for (const [key, entity] of after.entities) {
      const previous = before.entities.get(key);
      const changed = previous !== entity && (!previous || !previous.shape.IsSame(entity.shape));
      const known = this.state.modifiedBy.get(key);
      if (changed) modifiedBy.set(key, operation);
      else if (known !== undefined) modifiedBy.set(key, known);
    }
    const operations = new Map(this.state.operations).set(keyOf(operation), {
      id: (operation as readonly FsValue[]).map((part) => String(untag(part))),
      builtin,
      definition,
      before,
      ...(this.state.booleanInputs && { booleanInputs: this.state.booleanInputs }),
    });
    operationsAt.set(after, operations);
    this.state = {
      ...this.state,
      booleanInputs: undefined,
      lastOperation: operation,
      modifiedBy,
      operations,
    };
  }
  /** The last operation's id, or undefined before any has run. */
  get lastOperation(): FsValue {
    return this.state.lastOperation;
  }
  /**
   * The id of the last operation that created or changed an entity. Entities no operation has
   * touched (sketch output, a STEP base, picked points) were made by their `createdBy`.
   */
  lastModifyingOperation(entityId: string, createdBy: readonly string[]): FsValue {
    return this.state.modifiedBy.get(entityId) ?? [...createdBy];
  }

  /** A query `setQueryVariable` stored, or undefined when there's none of that name. */
  getQueryVariable(name: string): FsValue {
    const entry = this.state.queryVariables.getField(name);
    return entry instanceof FsMap ? entry.getField("value") : undefined;
  }
  setQueryVariable(name: string, value: FsValue, description: FsValue) {
    this.state = {
      ...this.state,
      queryVariables: this.state.queryVariables.set(
        name,
        FsMap.fromEntries([
          ["value", value],
          ["description", description],
        ]),
      ),
    };
  }

  /** Name to `{ value, description }`, of query variables. */
  queryVariables(): FsMap {
    return this.state.queryVariables;
  }

  /** Name to value. */
  variables(): FsMap {
    return FsMap.fromEntries(
      this.state.variables
        .entries()
        .map(([name, entry]) => [name, (entry as FsMap).getField("value")] as const),
    );
  }
  /** Name to `{ value, description }`. */
  variablesWithDescriptions(): FsMap {
    return this.state.variables;
  }

  status(id: FsValue): FsMap {
    return this.statuses.get(keyOf(untag(id))) ?? OK_STATUS;
  }
  setStatus(id: FsValue, status: FsMap) {
    this.statuses.set(keyOf(untag(id)), status);
  }
  clearStatus(id: FsValue) {
    this.statuses.delete(keyOf(untag(id)));
  }
}
