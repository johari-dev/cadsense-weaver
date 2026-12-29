import { GeometryReuse, ShiftedGeometry, type SavedGeometry } from "../geometry/Reuse.ts";
import type { GeometryState } from "../geometry/Model.ts";
import type { Oc } from "../geometry/occt.ts";
import type { FeatureRun, FeatureStep } from "../Runtime.ts";
import { writePick, type PickOptions, type WrittenPick } from "../geometry/WritePick.ts";
import { FsFault, FsThrow } from "../runtime/Errors.ts";
import { TableReads, type ModelContext } from "../runtime/ModelContext.ts";
import type { ModuleInstance } from "../runtime/Modules.ts";
import { formatValue, FsBuiltin, FsMap, FsTagged, untag, type FsValue } from "../runtime/Value.ts";
import {
  functionName,
  type FeatureListJson,
  type ParameterJson,
  type ReplayFeature,
  type SketchReferences,
} from "./FeatureList.ts";

/** Source pinned to the feature's namespace, including its non-standard Feature Studio imports. */
export interface CustomFeatureSource {
  readonly namespace: string;
  readonly source: string;
  readonly imports?: readonly {
    readonly path: string;
    readonly version: string;
    readonly source: string;
  }[];
}

export interface RebuildOptions {
  readonly customFeatures?: readonly CustomFeatureSource[];
  /** Only the original synced list can establish ambiguous arc names. For size edits,
   * pass its recorded outlines. Use null to disable both interpretations after a selection edit. */
  readonly arcNames?: "sync" | ReadonlyMap<string, string | null>;
  /** What a sketch's references to other geometry mean, where the list only has transient ids. */
  readonly references?: SketchReferences;
  /** Features whose ERROR doesn't end the rebuild, by id: ones known to fail in Onshape too. */
  readonly mayFail?: ReadonlySet<string>;
  /**
   * Called just before a feature runs, with its place in `Rebuild.features`' order; not for kept
   * ones. Running a feature can't be interrupted, so this tells a watcher which one takes too long.
   */
  readonly onFeature?: (index: number, featureId: string) => void;
  /**
   * Leave out what can't be built and go on, instead of ending there. What comes after is then built on
   * less than Onshape has: a feature that names what's missing is left out too, but one that takes
   * whatever there is, such as a cut through all parts, isn't. So none of it is right before it has been
   * held against Onshape's own.
   */
  readonly leaveOut?: boolean;
}

/** A feature the rebuild got to, and how it went. */
export type RebuiltFeature = Pick<ReplayFeature, "featureId" | "name" | "featureType" | "isFinal"> &
  FeatureRun & {
    /** Shared by identity only while the exact same feature work is retained in this studio. */
    readonly execution?: object;
  };

export interface Rebuild {
  readonly arcNames: ReadonlyMap<string, string>;
  /**
   * The features in order, without suppressed ones, up to and including the one that ended the
   * rebuild: the first that faulted, or that ended in an ERROR `mayFail` doesn't allow. With `leaveOut`,
   * all of them.
   */
  readonly features: readonly RebuiltFeature[];
  /** Whether every feature ran, none ending the rebuild or left out. */
  readonly complete: boolean;
  /** The ids of those that `leaveOut` left out, in order. */
  readonly leftOut: readonly string[];
  /** How many leading features were kept from the last rebuild instead of run again. */
  readonly reused: number;
  /**
   * What's built so far. A feature that ended the rebuild left nothing of its own in it; a point or
   * sketch Onshape made for it, run just before, stays.
   */
  readonly geometry: GeometryState | null;
  /** The kernel that holds it, for `tessellate`; null without one. */
  readonly oc: Oc | null;
  /** For queries about what's built. Running features in it doesn't change the studio. */
  readonly context: FsValue;
  /** The model as each of `features` found it, and as the last one left it: one more than those. */
  readonly models: readonly ModelContext[];
  /** The ids a query finds as an input of the feature at `index` in `features`. Null if it can't be told. */
  readonly find: (index: number, query: string) => readonly string[] | null;
  /**
   * The query for a face, edge or other entity someone picked on this shape, by its entity's id, or
   * why there's none. It names the same thing in Onshape, and still does once sizes change (see
   * `writePick`). It was resolved here as a feature's input would be, and found just that entity.
   */
  readonly pick: (entityId: string, options?: PickOptions) => WrittenPick;
}

/** What a studio needs from the runtime. */
export interface StudioEngine {
  /** A context with the default features only. */
  readonly start: FsValue;
  readonly load: (
    list: FeatureListJson,
    references: SketchReferences | undefined,
  ) => { readonly module: ModuleInstance; readonly features: readonly ReplayFeature[] };
  readonly run: (context: FsValue, step: FeatureStep, index: number) => FeatureRun;
  /**
   * The ids of the entities a query finds as a feature's input, with every check a replayed one
   * gets. Throws if it can't be read or isn't certain.
   */
  readonly find: (context: FsValue, query: string) => readonly string[];
}

/** A feature that ran: what decided how, how it went, and the context after it. */
interface Kept {
  readonly execution: object;
  readonly reads: TableReads;
  readonly featureType: string;
  readonly outlines: readonly { name: string; outline: string | undefined; accepted: boolean }[];
  readonly featureId: string;
  readonly steps: readonly SavedGeometry[];
  readonly key: string;
  readonly run: FeatureRun;
  readonly context: FsValue;
}

const repeats = (feature: FeatureListJson["features"][number] | undefined, featureId: string) =>
  feature?.parameters.some(({ featureIds }) => featureIds?.includes(featureId)) === true;

const modelIn = (context: FsValue) => (untag(context) as FsBuiltin<ModelContext>).native;

/** The names of variables that a feature may set: one of a custom feature's can be any text it's given. */
export const namesSetBy = ({
  featureType,
  namespace,
  parameters,
}: FeatureListJson["features"][number]): string[] => {
  const textsIn = (inputs: readonly ParameterJson[]): string[] =>
    inputs.flatMap(({ value, items = [] }) => [
      ...(typeof value === "string" ? [value] : []),
      ...items.flatMap((item) => textsIn(item.parameters)),
    ]);
  // The list can leave it out for one of Onshape's own.
  if (namespace) return textsIn(parameters);
  return featureType === "assignVariable"
    ? textsIn(parameters.filter(({ parameterId }) => parameterId === "name"))
    : [];
};

/** For a feature that repeats others, one of which was left out: std would repeat the rest without a word. */
const withoutOne = (missing: string): FeatureRun => ({
  status: "ERROR",
  statusEnum: null,
  message: null,
  faultyParameters: [],
  errorEntities: [],
  undrawnErrorEntities: [],
  manipulators: FsMap.empty,
  variables: FsMap.empty,
  console: [],
  fault: {
    reason: "unsupported-builtin",
    message: `It repeats "${missing}", which was left out.`,
    stack: [],
  },
  exceptions: [],
});

export const forked = (context: FsValue): FsValue => {
  const fork = new FsBuiltin((untag(context) as FsBuiltin<ModelContext>).native.fork());
  return context instanceof FsTagged ? new FsTagged(context.tag, fork) : fork;
};

/**
 * A Part Studio that is rebuilt whenever its feature list changes, from the first changed feature
 * on. What's before it is kept from the last rebuild.
 *
 * A feature is unchanged when the function generated for it is: that holds its inputs, sketch and
 * picks, and nothing that doesn't matter to it, like its name. What it reads besides (variables,
 * geometry) comes from the features before, which are unchanged too.
 */
export class PartStudio {
  private readonly create: (sources: readonly CustomFeatureSource[]) => StudioEngine;
  private current?: { readonly key: string; readonly engine: StudioEngine };
  private kept: readonly Kept[] = [];

  constructor(create: (sources: readonly CustomFeatureSource[]) => StudioEngine) {
    this.create = create;
  }

  rebuild(list: FeatureListJson, options: RebuildOptions = {}): Rebuild {
    const { references, mayFail, onFeature, leaveOut = false, customFeatures = [] } = options;
    // The feature JSON can stay the same while its code changes or access is
    // lost. Neither cached failures nor successful prefixes survive that.
    const key = customFeatures.length ? JSON.stringify(customFeatures) : "";
    if (this.current?.key !== key) {
      this.kept = [];
      this.current = { key, engine: this.create(customFeatures) };
    }
    const { engine } = this.current;
    const { module, features } = engine.load(list, references);
    const allowed = (featureId: string) => mayFail?.has(featureId) === true;
    const given = new Map(list.features.map((feature) => [feature.featureId, feature]));
    const setBy = (featureId: string) => {
      const feature = given.get(featureId);
      return feature ? namesSetBy(feature) : [];
    };
    const keys = features.map(
      ({ featureId, source }) =>
        `${allowed(featureId) ? "may fail" : ""}\n${setBy(featureId).join("\n")}\n${source}`,
    );
    const fails = (run: FeatureRun, index: number) =>
      run.fault !== null || (run.status === "ERROR" && !allowed(features[index]!.featureId));
    const accepts = (name: string, outline: string | undefined) =>
      options.arcNames === "sync" || options.arcNames?.get(name) === outline;
    const unchanged = this.kept.slice(0, this.unchanged(features, keys, accepts));
    // One that was left out the last time ends this one, if nothing is to be left out now.
    const end = leaveOut ? -1 : unchanged.findIndex(({ run }, index) => fails(run, index));
    const kept = end < 0 ? unchanged : unchanged.slice(0, end + 1);
    const reused = kept.length;
    // A table edit can insert rows ahead of the entire studio. Match candidates by feature,
    // then let GeometryReuse check the resolved inputs and history of every operation.
    const previous = new Map(this.kept.map(({ featureId, steps }) => [featureId, steps]));
    const shifted = new ShiftedGeometry();
    const last = this.kept;
    const first = features.findIndex((f) => f.featureType !== "assignVariable");
    const prior = last.findIndex((f) => f.featureType !== "assignVariable");
    // A table edit can shift all subsequent rows. Compare the program
    // after the assignments, including any functions a pattern can call.
    let until = first;
    if (first > 0 && prior > 0 && reused < first)
      until += this.unchanged(
        features.slice(first),
        keys.slice(first),
        accepts,
        last.slice(prior),
        [...last.slice(0, prior), ...features.slice(0, first)],
      );
    // A rebuild a crash cuts short leaves only what was true before it.
    this.kept = kept;
    let ended = end >= 0;
    for (let index = reused; index < features.length && !ended; index++) {
      const { featureId } = features[index]!;
      const context = forked(kept.at(-1)?.context ?? engine.start);
      const step = { module, feature: functionName(featureId), id: featureId, isStd: true };
      const missing = kept.findIndex(
        (one, at) => fails(one.run, at) && repeats(given.get(featureId), features[at]!.featureId),
      );
      const model = modelIn(context);
      if (index >= first && index < until) {
        const at = prior + index - first;
        const old = last[at]!;
        if (
          missing < 0 &&
          !fails(old.run, index) &&
          model.keepAfterTableEdit(modelIn(last[at - 1]!.context), modelIn(old.context), old.reads)
        ) {
          kept.push({ ...old, context, run: { ...old.run, variables: model.variables() } });
          continue;
        }
        // Re-run faults to give them today's stack and diagnostic names.
        if (!fails(old.run, index)) until = index;
      }
      onFeature?.(index, featureId);
      const reads = new TableReads();
      model.tableReads = reads;
      const rebuilding = new GeometryReuse(previous.get(featureId), shifted);
      model.rebuilding = rebuilding;
      const outlines: Kept["outlines"][number][] = [];
      model.acceptsOutline = (pick, outline) => {
        const name = JSON.stringify([featureId, pick]);
        const accepted = accepts(name, outline);
        outlines.push({ name, outline, accepted });
        return accepted;
      };
      const run =
        missing < 0
          ? engine.run(context, step, index)
          : withoutOne(features[missing]!.name || features[missing]!.featureId);
      model.tableReads = undefined;
      model.rebuilding = undefined;
      model.acceptsOutline = undefined;
      const isLeftOut = fails(run, index);
      // What a variable was before isn't what a feature that would have set it left.
      if (isLeftOut) for (const name of setBy(featureId)) model.unset(name);
      kept.push({
        execution: {},
        reads,
        featureType: features[index]!.featureType,
        outlines,
        featureId,
        key: keys[index]!,
        run,
        context,
        steps: isLeftOut ? [] : rebuilding.built,
      });
      ended = isLeftOut && !leaveOut;
    }
    const leftOut = kept.flatMap((one, index) =>
      leaveOut && fails(one.run, index) ? [features[index]!.featureId] : [],
    );
    const contexts = [engine.start, ...kept.map((one) => one.context)];
    const context = forked(contexts.at(-1)!);
    const model = modelIn(context);
    const arcNames = new Map<string, string>();
    for (const one of kept)
      for (const { name, outline, accepted } of one.outlines)
        if (accepted && outline !== undefined && !one.run.fault && one.run.status !== "ERROR")
          arcNames.set(name, outline);
    return {
      arcNames,
      features: kept.map(({ run, execution }, index) => {
        const { featureId, name, featureType, isFinal } = features[index]!;
        return { featureId, name, featureType, isFinal, execution, ...run };
      }),
      complete: !ended && leftOut.length === 0,
      leftOut,
      reused,
      geometry: model.oc ? model.geometry : null,
      oc: model.oc,
      context,
      models: contexts.map(modelIn),
      find: (index, query) => {
        try {
          const at = forked(contexts[index]!);
          modelIn(at).acceptsOutline = (pick, outline) => {
            const name = JSON.stringify([features[index]?.featureId, pick]);
            // A skipped feature contributes no new names, but the original still restricts it.
            return accepts(name, outline) && arcNames.get(name) === outline;
          };
          return engine.find(at, query);
        } catch (error) {
          if (error instanceof FsFault || error instanceof FsThrow) return null;
          throw error;
        }
      },
      pick: (entityId, options) => this.pick(engine, context, entityId, options),
    };
  }

  private pick(
    engine: StudioEngine,
    context: FsValue,
    entityId: string,
    options?: PickOptions,
  ): WrittenPick {
    const model = modelIn(context);
    const entity = model.geometry.entities.get(entityId);
    if (!entity) return { refused: "It isn't part of this shape." };
    const written = writePick(
      { state: model.geometry, operation: (id) => model.operation(id) },
      entity,
      options,
    );
    if ("refused" in written) return written;
    try {
      const found = engine.find(forked(context), written.query);
      return found.length === 1 && found[0] === entityId
        ? written
        : { refused: "Its description fits something else too." };
    } catch (error) {
      if (error instanceof FsFault) return { refused: error.message };
      if (error instanceof FsThrow) return { refused: formatValue(error.value) };
      throw error;
    }
  }

  /** How many leading features are as they were in the last rebuild. */
  private unchanged(
    features: readonly ReplayFeature[],
    keys: readonly string[],
    accepts: (name: string, outline: string | undefined) => boolean,
    saved = this.kept,
    assignments: readonly { featureId: string }[] = [],
  ): number {
    const differs = keys.findIndex((key, index) => {
      const previous = saved[index];
      return (
        previous?.key !== key ||
        previous.featureId !== features[index]!.featureId ||
        previous.outlines.some(({ name, outline, accepted }) => accepts(name, outline) !== accepted)
      );
    });
    let same = differs < 0 ? keys.length : differs;
    // A pattern repeats features by calling their functions, which could be ones further down.
    for (;;) {
      const later = [...assignments, ...features.slice(same), ...saved.slice(same)].map(
        ({ featureId }) => `${functionName(featureId)}(`,
      );
      // Most generated functions never call another feature. Check for
      // the call syntax once before searching for each possible callee.
      const caller = keys
        .slice(0, same)
        .findIndex((key) => /run_\w*\(/.test(key) && later.some((name) => key.includes(name)));
      if (caller < 0) return same;
      same = caller;
    }
  }
}
