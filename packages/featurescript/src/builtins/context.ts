import { startsWith } from "../geometry/Model.ts";
import type { Oc } from "../geometry/occt.ts";
import type { BuiltinImpl } from "../runtime/Interpreter.ts";
import { ModelContext, type PatternInstance, type Placement } from "../runtime/ModelContext.ts";
import {
  equals,
  formatValue,
  FsBuiltin,
  FsMap,
  FsTagged,
  untag,
  type FsValue,
} from "../runtime/Value.ts";
import { array, checkStored, context, map, string } from "./args.ts";
import { idOf, kernel, resolve, vector } from "./geometryArgs.ts";
import { stdEnum, stdTagged } from "./std.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

/** The token `@startFeature` returns. std stores it in `var token is map`, so it has to be a map. */
const tokenOf = (value: FsValue): number | null => {
  const t = untag(value);
  const n = t instanceof FsMap ? t.getField("token") : undefined;
  return typeof n === "number" ? n : null;
};

/** Status maps hold plain strings; std's `getFeatureStatus` re-tags them. */
const plainStatus = (status: FsMap) =>
  FsMap.fromEntries(
    status
      .entries()
      .map(
        ([key, value]) =>
          [key, key === "statusType" || key === "statusEnum" ? untag(value) : value] as const,
      ),
  );

const UNMOVED: Placement = {
  linear: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  translation: [0, 0, 0],
};
type Triple = readonly [number, number, number];
const turned = (linear: readonly Triple[], v: Triple) =>
  linear.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]) as [number, number, number];
const transposed = (linear: readonly Triple[]) =>
  [0, 1, 2].map((j) => linear.map((row) => row[j]!) as [number, number, number]);

/** `inner`, then `outer`. */
const after = (outer: Placement, inner: Placement): Placement => ({
  // A product's rows: each of the outer's, through the inner's columns.
  linear: outer.linear.map((row) => turned(transposed(inner.linear), row)),
  translation: turned(outer.linear, inner.translation).map((c, i) => c + outer.translation[i]!) as [
    number,
    number,
    number,
  ],
});
/** Undoes a pattern's transform: a turn, a shift or a mirror, whose inverse is its transpose. */
const undone = ({ linear, translation }: Placement): Placement => {
  const back = transposed(linear);
  return {
    linear: back,
    translation: turned(back, translation).map((c) => -c) as [number, number, number],
  };
};
/**
 * Where the instances put things together, given outermost first. An inner pattern's direction or
 * axis is the original's (std takes the outer transform off it), so its transform comes first.
 */
const composed = (instances: readonly PatternInstance[]): Placement =>
  instances.reduce<Placement>((outer, { transform }) => after(outer, transform), UNMOVED);

/** A transform as the raw map std reads. */
const asMap = ({ linear, translation }: Placement): FsMap =>
  FsMap.fromEntries([
    ["linear", linear],
    ["translation", translation],
  ]);

/** Builtins that only feed Onshape's UI (highlights, dimension labels); display.ts handles error entities and manipulators. Locally they do nothing. */
const UI_ONLY = [
  "recordQuery",
  "setFeatureComputedParameter",
  "setHighlightedEntities",
  "setDimensionedEntities",
  "setExternalDisambiguation",
  "setFeatureHiddenParameters",
  "addDebugEntities",
  "addAuxiliaryEntities",
  "addReferenceCSysFrame",
  "setPatternData",
  "startTimer",
  "printTimer",
] as const satisfies readonly StdBuiltinName[];
const noop: BuiltinImpl = () => undefined;

/** Context builtins; contexts get geometry when the runtime has a kernel. */
export const contextBuiltins = (oc: Oc | null) =>
  ({
    ...(Object.fromEntries(UI_ONLY.map((name) => [name, noop])) as Record<
      (typeof UI_ONLY)[number],
      BuiltinImpl
    >),

    newContext: ([version]) => new FsBuiltin(new ModelContext(version, oc)),
    isContext: ([value]) => value instanceof FsBuiltin && value.native instanceof ModelContext,

    startFeature: ([ctx, id, definition], call) => {
      const fields = untag(definition);
      const asVersion = fields instanceof FsMap ? fields.getField("asVersion") : undefined;
      return FsMap.fromEntries([["token", context(call, ctx).start(id, asVersion)]]);
    },
    endFeature: ([ctx, id, token], call) => {
      context(call, ctx).end(tokenOf(token), id);
      return undefined;
    },
    abortFeature: ([ctx, id, token], call) => {
      context(call, ctx).abort(tokenOf(token), id);
      return undefined;
    },

    // A missing name returns `defaultValue` when std passes one, and throws otherwise.
    getVariable: ([ctx, args], call) => {
      const definition = map(call, args, "definition");
      const name = string(call, definition.getField("name"), "name");
      const c = context(call, ctx);
      if (c.hasVariable(name)) return c.getVariable(name);
      if (definition.has("defaultValue")) return definition.getField("defaultValue");
      return call.fail(`Variable "${name}" not found.`);
    },
    setVariable: ([ctx, args], call) => {
      const definition = map(call, args, "definition");
      checkStored(call, definition);
      context(call, ctx).setVariable(
        string(call, definition.getField("name"), "name"),
        definition.getField("value"),
        definition.getField("description"),
      );
      return undefined;
    },
    // std's Variable feature probes this without a default (in `try silent`) to keep query and
    // plain variable names apart, so a missing name must throw.
    getQueryVariable: ([ctx, args], call) => {
      const definition = map(call, args, "definition");
      const name = string(call, definition.getField("name"), "name");
      const query = context(call, ctx).getQueryVariable(name);
      if (query !== undefined) return query;
      if (definition.has("defaultValue")) return definition.getField("defaultValue");
      return call.fail(`Query variable "${name}" not found.`);
    },
    setQueryVariable: ([ctx, args], call) => {
      const definition = map(call, args, "definition");
      const value = definition.getField("value");
      if (!(untag(value) instanceof FsMap)) return call.fail("value must be a Query.");
      checkStored(call, definition);
      context(call, ctx).setQueryVariable(
        string(call, definition.getField("name"), "name"),
        value,
        definition.getField("description"),
      );
      return undefined;
    },
    getAllVariables: ([ctx], call) => {
      const c = context(call, ctx);
      if (c.tableReads) c.tableReads.all = true;
      return c.variables();
    },
    getAllVariablesAndDescriptions: ([ctx], call) => {
      const c = context(call, ctx);
      if (c.tableReads) c.tableReads.all = true;
      return c.variablesWithDescriptions();
    },

    functionReportFeatureStatus: ([ctx, id, status], call) => {
      checkStored(call, status);
      context(call, ctx).setStatus(id, plainStatus(map(call, status, "status")));
      return undefined;
    },
    functionGetFeatureStatus: ([ctx, id], call) => context(call, ctx).status(id),
    clearFeatureStatus: ([ctx, id], call) => {
      context(call, ctx).clearStatus(id);
      return true;
    },

    // The active feature's version, or `asVersion` when given (sketch.fs passes its own before the
    // sketch's subfeature holds the context back).
    isAtVersionOrLater: ([ctx, version, asVersion], call) => {
      const current = asVersion ?? context(call, ctx).activeVersion;
      if (
        !(current instanceof FsTagged) ||
        !(version instanceof FsTagged) ||
        current.tag !== version.tag
      )
        return call.fail("isAtVersionOrLater needs FeatureScriptVersionNumber values.");
      return (
        (current.tag.ordinals.get(current.value as string) ?? -1) >=
        (version.tag.ordinals.get(version.value as string) ?? Number.POSITIVE_INFINITY)
      );
    },
    getCurrentVersion: ([ctx], call) => untag(context(call, ctx).activeVersion),
    getLastActiveId: ([ctx], call) => {
      const c = context(call, ctx);
      if (c.tableReads) c.tableReads.all = true;
      return untag(c.lastActiveId);
    },
    // The real id of the last operation (recorded around every op* builtin in createBuiltins).
    lastOperationId: ([ctx], call) =>
      context(call, ctx).lastOperation ??
      call.unsupported("lastOperationId: no operation has run in this context yet."),
    /** The id of the last operation that created or changed the first entity of `entity`. */
    lastModifyingOperationId: ([ctx, args], call) => {
      const { model, oc } = kernel(call, ctx);
      const entity = resolve(call, model, oc, map(call, args, "definition").getField("entity"))[0];
      if (!entity) return call.fail("lastModifyingOperationId: entity resolves to nothing.");
      return model.lastModifyingOperation(entity.id, entity.createdBy);
    },
    valuesSortedById: ([ctx, idToValue], call) => {
      const c = context(call, ctx);
      return map(call, idToValue, "idToValue")
        .entries()
        .map(([id, value]) => ({
          order:
            c.startOrder(id) ??
            call.unsupported(`valuesSortedById: ${formatValue(id)} never started in this context.`),
          value,
        }))
        .sort((a, b) => a.order - b.order)
        .map(({ value }) => value);
    },
    /** True when a key is the id of a sketch (the id passed to `newSketch`), not just a feature with one. */
    containsSketch: ([ctx, idToValue], call) => {
      const model = context(call, ctx);
      const sketches = [...model.geometry.entities.values()].flatMap((entity) =>
        entity.sketch ? [entity.sketch.sketchId] : [],
      );
      return map(call, idToValue, "idToValue")
        .entries()
        .some(([key]) => {
          if (!Array.isArray(untag(key)))
            return call.fail("containsSketch needs a map keyed by Id.");
          const id = idOf(key);
          return sketches.some(
            (sketchId) => sketchId.length === id.length && startsWith(sketchId, id),
          );
        });
    },
    // Std: "Only accessible during tables, editing logic and manipulator change function"; std's
    // callers catch the error and fall back.
    getFeatureName: (_args, call) =>
      call.fail(
        "getFeatureName can't be called inside a feature. Onshape allows it only in table functions, editing logic and manipulator change functions.",
      ),
    /** The `FeatureScript <version>;` of the module making the call, as std documents. */
    getLanguageVersion: (_args, call) =>
      call.module.ast.version ?? call.fail("The calling module has no FeatureScript version."),
    // Order disambiguation names entities across regenerations; a local run has only one.
    skipOrderDisambiguation: noop,
    // Converting to the current version (no version) changes nothing.
    convert: ([value, version], call) =>
      version === undefined
        ? value
        : call.unsupported("@convert to a FeatureScript version is not supported locally yet."),
    clampContextVersion: ([ctx, args], call) => {
      const loaded = context(call, map(call, args, "definition").getField("loadedContext"));
      if (!equals(loaded.version, context(call, ctx).version))
        return call.unsupported(
          "Clamping a context made at another FeatureScript version is not supported locally yet.",
        );
      return undefined;
    },
    isInFeaturePattern: ([ctx], call) => context(call, ctx).patternInstances.length > 0,
    isInSheetMetalFeature: () => false,
    // Parameter tolerances only exist in Onshape's feature dialog; locally no parameter is tolerant.
    getTolerantParameterIds: () => FsMap.empty,
    getParameterToleranceInfo: (_args, call) =>
      stdTagged(call, "toleranceTypes.fs", "ToleranceInfo", [
        ["toleranceType", stdEnum(call, "toleranceTypes.fs", "ToleranceType", "NONE")],
        ["usePrecisionOverride", false],
      ]),
    // std's feature patterns run the features again per instance, each under its own id with its
    // transform on a stack that the features read to place themselves.
    setFeaturePatternInstanceData: ([ctx, id, value], call) => {
      const transform = map(
        call,
        map(call, value, "definition").getField("transform"),
        "transform",
      );
      const row = (item: FsValue) => vector(call, item, 3, "transform.linear");
      context(call, ctx).enterPatternInstance({
        id: idOf(id),
        transform: {
          linear: array(call, transform.getField("linear"), "transform.linear").map(row),
          translation: vector(call, transform.getField("translation"), 3, "transform.translation"),
        },
      });
      return undefined;
    },
    unsetFeaturePatternInstanceData: ([ctx, id], call) => {
      context(call, ctx).leavePatternInstance(idOf(id));
      return undefined;
    },
    getFullPatternTransform: ([ctx], call) => asMap(composed(context(call, ctx).patternInstances)),
    // What takes a reference from where it is to where the innermost instance wants it: all the
    // transforms, after undoing those of the deepest instance that made one and the ones around it.
    getRemainderPatternTransform: ([ctx, value], call) => {
      const model = context(call, ctx);
      const instances = model.patternInstances;
      if (instances.length === 0 || !model.oc) return asMap(UNMOVED);
      const references = resolve(
        call,
        model,
        model.oc,
        map(call, value, "definition").getField("references"),
      );
      const deepest = instances.findLastIndex(({ id }) =>
        references.some((entity) => startsWith(entity.createdBy, id)),
      );
      // Nothing left to do, without rounding: std tells that apart exactly.
      if (deepest === instances.length - 1) return asMap(UNMOVED);
      const full = composed(instances);
      return asMap(
        deepest < 0 ? full : after(full, undone(composed(instances.slice(0, deepest + 1)))),
      );
    },

    print: ([text], call) => {
      call.interpreter.console.push(string(call, text, "value"));
      return undefined;
    },
    report: ([text], call) => {
      call.interpreter.console.push(String(untag(text)));
      return undefined;
    },
  }) satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;
