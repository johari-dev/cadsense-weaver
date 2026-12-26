import type { GeometryState } from "../geometry/Model.ts";
import type { Oc } from "../geometry/occt.ts";
import type { FeatureRun, FeatureStep } from "../Runtime.ts";
import { writePick, type PickOptions, type WrittenPick } from "../geometry/WritePick.ts";
import { FsFault, FsThrow } from "../runtime/Errors.ts";
import type { ModelContext } from "../runtime/ModelContext.ts";
import type { ModuleInstance } from "../runtime/Modules.ts";
import { formatValue, FsBuiltin, FsTagged, untag, type FsValue } from "../runtime/Value.ts";
import {
  functionName,
  type FeatureListJson,
  type ReplayFeature,
  type SketchReferences,
} from "./FeatureList.ts";

export interface RebuildOptions {
  /** What a sketch's references to other geometry mean, where the list only has transient ids. */
  readonly references?: SketchReferences;
  /** Features whose ERROR doesn't end the rebuild, by id: ones known to fail in Onshape too. */
  readonly mayFail?: ReadonlySet<string>;
  /**
   * Called just before a feature runs, with its place in `Rebuild.features`' order; not for kept
   * ones. Running a feature can't be interrupted, so this tells a watcher which one takes too long.
   */
  readonly onFeature?: (index: number, featureId: string) => void;
}

/** A feature the rebuild got to, and how it went. */
export type RebuiltFeature = Pick<ReplayFeature, "featureId" | "name" | "featureType" | "isFinal"> &
  FeatureRun;

export interface Rebuild {
  /**
   * The features in order, without suppressed ones, up to and including the one that ended the
   * rebuild: the first that faulted, or that ended in an ERROR `mayFail` doesn't allow.
   */
  readonly features: readonly RebuiltFeature[];
  /** Whether every feature ran, none ending the rebuild. */
  readonly complete: boolean;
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
  /**
   * The query for a face, edge or other entity someone picked on this shape, by its entity's id, or
   * why there's none. It names the same thing in Onshape, and still does once sizes change (see
   * `writePick`). It was resolved here as a feature's input would be, and found just that entity.
   */
  readonly pick: (entityId: string, options?: PickOptions) => WrittenPick;
}

/** What a studio needs from the runtime. */
interface Engine {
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
  readonly key: string;
  readonly run: FeatureRun;
  readonly context: FsValue;
}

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
  private readonly engine: Engine;
  private kept: readonly Kept[] = [];

  constructor(engine: Engine) {
    this.engine = engine;
  }

  rebuild(list: FeatureListJson, options: RebuildOptions = {}): Rebuild {
    const { references, mayFail, onFeature } = options;
    const { module, features } = this.engine.load(list, references);
    const allowed = (featureId: string) => mayFail?.has(featureId) === true;
    const keys = features.map(
      ({ featureId, source }) => `${allowed(featureId) ? "may fail" : ""}\n${source}`,
    );
    const reused = this.unchanged(features, keys);
    const kept = this.kept.slice(0, reused);
    // A rebuild a crash cuts short leaves only what was true before it.
    this.kept = kept;
    const ends = ({ run }: Kept, index: number) =>
      run.fault !== null || (run.status === "ERROR" && !allowed(features[index]!.featureId));
    let ended = kept.length > 0 && ends(kept.at(-1)!, kept.length - 1);
    for (let index = reused; index < features.length && !ended; index++) {
      const { featureId } = features[index]!;
      onFeature?.(index, featureId);
      const context = forked(kept.at(-1)?.context ?? this.engine.start);
      const step = { module, feature: functionName(featureId), id: featureId, isStd: true };
      kept.push({ key: keys[index]!, run: this.engine.run(context, step, index), context });
      ended = ends(kept.at(-1)!, index);
    }
    const context = forked(kept.at(-1)?.context ?? this.engine.start);
    const model = (untag(context) as FsBuiltin<ModelContext>).native;
    return {
      features: kept.map(({ run }, index) => {
        const { featureId, name, featureType, isFinal } = features[index]!;
        return { featureId, name, featureType, isFinal, ...run };
      }),
      complete: !ended,
      reused,
      geometry: model.oc ? model.geometry : null,
      oc: model.oc,
      context,
      pick: (entityId, options) => this.pick(context, entityId, options),
    };
  }

  private pick(context: FsValue, entityId: string, options?: PickOptions): WrittenPick {
    const model = (untag(context) as FsBuiltin<ModelContext>).native;
    const entity = model.geometry.entities.get(entityId);
    if (!entity) return { refused: "It isn't part of this shape." };
    const written = writePick(
      { state: model.geometry, operation: (id) => model.operation(id) },
      entity,
      options,
    );
    if ("refused" in written) return written;
    try {
      const found = this.engine.find(forked(context), written.query);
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
  private unchanged(features: readonly ReplayFeature[], keys: readonly string[]): number {
    const differs = keys.findIndex((key, index) => this.kept[index]?.key !== key);
    let same = differs < 0 ? keys.length : differs;
    // A pattern repeats features by calling their functions, which could be ones further down.
    for (;;) {
      const later = features.slice(same).map(({ featureId }) => `${functionName(featureId)}(`);
      const caller = keys
        .slice(0, same)
        .findIndex((key) => later.some((name) => key.includes(name)));
      if (caller < 0) return same;
      same = caller;
    }
  }
}
