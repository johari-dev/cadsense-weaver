// oxlint-disable effecttsgo/node-builtin-import -- the runtime reads vendored std files from disk.
import * as NodeFS from "node:fs";
import { featureDisplay } from "./builtins/display.ts";
import { createBuiltins } from "./builtins/index.ts";
import { updateEntities, type Entity, type GeometryState } from "./geometry/Model.ts";
import { loadOcct, wasmMemoryBytes, type Oc } from "./geometry/occt.ts";
import { addConnectors } from "./geometry/Connectors.ts";
import { importStep } from "./geometry/Step.ts";
import {
  forked,
  PartStudio,
  type StudioEngine,
  type CustomFeatureSource,
} from "./replay/PartStudio.ts";
import {
  featureListModule,
  pickText,
  quantity,
  type FeatureListJson,
  type FeatureStudio,
  type SketchReferences,
} from "./replay/FeatureList.ts";
import { dialogOf, type Dialog } from "./replay/SinglePicks.ts";
import { FsFault, FsThrow, UNKNOWN_WAY, type FsFrame } from "./runtime/Errors.ts";
import { Interpreter } from "./runtime/Interpreter.ts";
import { ModelContext } from "./runtime/ModelContext.ts";
import {
  ModuleLoadError,
  ModuleLoader,
  STD_PREFIX,
  studioImport,
  type ModuleInstance,
} from "./runtime/Modules.ts";
import { formatValue, FsBuiltin, FsMap, untag, type FsValue } from "./runtime/Value.ts";
import { sameResult, turnings } from "./runtime/ways.ts";
import { formatDiagnostic, locate } from "./syntax/Diagnostic.ts";
import { parseExpression } from "./syntax/Parser.ts";
import { sourceFile } from "./syntax/Source.ts";

/** The vendored std, next to `src/` in the package. Bundled builds copy it and pass `stdDir`. */
export const STD_DIR = new URL("../std/", import.meta.url);

/**
 * Bodies from a base STEP file are created by this pseudo-feature, so `qCreatedBy(makeId("Base"))`
 * finds them. Features run after it as `Feature1`, `Feature2`, ...
 */
export const BASE_FEATURE_ID = ["Base"] as const;

/**
 * Points picked in the file panel become mate connectors created by this pseudo-feature, so
 * `qCreatedBy(makeId("Picked") + "c1", EntityType.BODY)` finds the one with id `c1`.
 */
export const PICKED_FEATURE_ID = ["Picked"] as const;

/** A mate connector made before the features run: an origin in meters and its Z axis. */
export interface PickedConnector {
  readonly id: string;
  readonly origin: readonly [number, number, number];
  readonly zAxis: readonly [number, number, number];
}

/** Reads `onshape/std/*.fs` from the vendored std in `dir`. */
const readStd = (path: string, dir: URL = STD_DIR): string | undefined => {
  if (!path.startsWith(STD_PREFIX)) return undefined;
  const name = path.slice(STD_PREFIX.length);
  if (!/^[A-Za-z0-9_.]+\.fs$/.test(name)) return undefined;
  try {
    return NodeFS.readFileSync(new URL(name, dir), "utf8");
  } catch {
    return undefined;
  }
};

export interface RuntimeOptions {
  /** Sources for non-std modules, by import path. */
  readonly readModule?: (path: string) => string | undefined;
  readonly maxSteps?: number;
  /** Where the vendored std lives, as a directory URL ending in `/`. Defaults to {@link STD_DIR}. */
  readonly stdDir?: URL;
  /** The geometry kernel. Without it, geometry builtins stop the run as unsupported. */
  readonly oc?: Oc | null;
}

export type FeatureStatusType = "OK" | "INFO" | "WARNING" | "ERROR";

/** A stop FeatureScript can't catch, such as an unsupported builtin. */
export interface RunFault {
  readonly reason: FsFault["reason"];
  readonly message: string;
  readonly stack: readonly FsFrame[];
}

/** One feature's outcome. */
export interface FeatureRun {
  readonly status: FeatureStatusType;
  /** The `ErrorStringEnum` member reported, e.g. `REGEN_ERROR` or `CUSTOM_ERROR`. */
  readonly statusEnum: string | null;
  /** The custom message from `regenError("...")`, if any. */
  readonly message: string | null;
  /**
   * The inputs its status blames (`regenError(message, ["waypoints"])`, warnings' associated
   * parameters), which Onshape outlines in the dialog. A list item's inner input is std's
   * `faultyArrayParameterId`, `waypoints[1].height`.
   */
  readonly faultyParameters: readonly string[];
  /**
   * Entities its `setErrorEntities` (or a thrown `regenError`'s entities) marked, as they were
   * then: Onshape shows them in red, even after a failed feature's rollback removed them.
   */
  readonly errorEntities: readonly Entity[];
  /** Why some error entities couldn't be found to draw; the feature's status doesn't change. */
  readonly undrawnErrorEntities: readonly string[];
  /** Manipulators it added (`addManipulators`), by key, as the dialog would show them. */
  readonly manipulators: FsMap;
  /** Context variables after the feature. A failed feature's are rolled back. */
  readonly variables: FsMap;
  readonly console: readonly string[];
  readonly fault: RunFault | null;
  /**
   * Exceptions raised and caught during the feature (std reports these as notices), in order, each
   * once where it was first thrown. The one that failed the feature is caught last, by std.
   */
  readonly exceptions: readonly { readonly message: string; readonly stack: readonly FsFrame[] }[];
}

/**
 * What a thrown value says: a `regenError`'s custom message or `ErrorStringEnum` member, a thrown
 * string as is, anything else formatted.
 */
function thrownMessage(value: FsValue): string {
  const thrown = untag(value);
  if (typeof thrown === "string") return thrown;
  if (thrown instanceof FsMap) {
    const custom = untag(thrown.getField("customMessage"));
    if (typeof custom === "string") return custom;
    const message = untag(thrown.getField("message"));
    if (typeof message === "string") return message;
  }
  return formatValue(value);
}

/** A feature to run: a `defineFeature` constant, its definition, and its feature id. */
export interface FeatureStep {
  readonly module: ModuleInstance;
  readonly feature: string;
  readonly definition?: FsMap;
  /**
   * The feature's own id, for a replayed feature: `feature` is then a function that takes the
   * context and the Part Studio's id and runs the feature under it (see `featureListModule`).
   * Without one the step runs as `Feature1`, `Feature2`, ...
   */
  readonly id?: string;
  /** It runs std's own feature, whose code reads each edge for itself (see `turnings`). */
  readonly isStd?: boolean;
}

const modelOf = (context: FsValue) => (untag(context) as FsBuiltin<ModelContext>).native;

/** Where a Part Studio's std enums are looked up. */
const SCOPE = `FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n`;

/** Several features run in order in one context, like a Part Studio's feature list. */
export interface PartStudioRun {
  readonly features: readonly FeatureRun[];
  /** The context's geometry after the last feature; null without a kernel. */
  readonly geometry: GeometryState | null;
  /** The geometry the last step started from, for before/after previews; null without a kernel. */
  readonly geometryBeforeLast: GeometryState | null;
  readonly oc: Oc | null;
}

/**
 * Loads modules and runs FeatureScript against the vendored std. One runtime keeps std's evaluated
 * constants between runs; each run gets a new context.
 */
export class FeatureScriptRuntime {
  readonly loader: ModuleLoader;
  readonly interpreter: Interpreter;
  private readonly oc: Oc | null;
  private readonly options: RuntimeOptions;

  constructor(options: RuntimeOptions = {}) {
    this.options = options;
    const { readModule, stdDir } = options;
    this.oc = options.oc ?? null;
    // A std path only ever reads the vendored std, so no other file can become std (which stays
    // loaded across runs and may call builtins).
    this.loader = new ModuleLoader((path) =>
      path.startsWith(STD_PREFIX) ? readStd(path, stdDir) : readModule?.(path),
    );
    this.interpreter = new Interpreter(this.loader, createBuiltins(options.oc ?? null), options);
  }

  /** A runtime with the OpenCascade geometry kernel loaded. */
  static async withGeometry(
    options: Omit<RuntimeOptions, "oc"> = {},
  ): Promise<FeatureScriptRuntime> {
    return new FeatureScriptRuntime({ ...options, oc: await loadOcct() });
  }

  /** WASM memory the geometry kernel holds, in bytes; it only grows. Zero without a kernel. */
  memoryBytes(): number {
    return this.oc ? wasmMemoryBytes(this.oc) : 0;
  }

  load(path: string, source?: string): ModuleInstance {
    return this.loader.load(path, source);
  }

  /** Calls a top-level std function by file and name, e.g. `("context.fs", "newContext")`. */
  callStd(file: string, name: string, args: readonly FsValue[] = []): FsValue {
    return this.interpreter.callFunction(this.stdValue(file, name), args);
  }

  /** A top-level std value by file and name, e.g. `("units.fs", "meter")`. */
  stdValue(file: string, name: string): FsValue {
    return this.interpreter.topLevelValue(this.loader.load(`${STD_PREFIX}${file}`), name);
  }

  /**
   * Evaluates a FeatureScript expression in `module`'s scope, e.g. a parameter value such as
   * `qContainsPoint(qCreatedBy(makeId("Feature1"), EntityType.FACE), vector(0, 0, 10) * millimeter)`.
   */
  evaluate(module: ModuleInstance, source: string): FsValue {
    const file = sourceFile(`${module.path} (expression)`, source);
    const { expression, diagnostics } = parseExpression(file);
    if (!expression || diagnostics.length)
      throw new Error(diagnostics.map((d) => formatDiagnostic(locate(file, d))).join("\n"));
    return this.interpreter.evaluate(expression, module);
  }

  /** Runs one feature as `Feature1` of a new context. */
  runFeature(module: ModuleInstance, feature: string, definition: FsMap = FsMap.empty): FeatureRun {
    return this.runFeatures([{ module, feature, definition }]).features[0]!;
  }

  /**
   * Runs features in order in one new context, as `Feature1`, `Feature2`, ..., on top of the bodies in
   * `base` (a STEP file) if given. Errors a feature raises
   * become its status, as in Onshape. A fault stops the run; later features don't run.
   * Parameters that reference earlier features are queries, which resolve when the feature runs.
   *
   * Like a Part Studio (std's `definePartStudio`), the context starts with the default features:
   * the Origin and the Top, Front and Right planes, made by `makeId("Origin")`, `makeId("Top")`, ...
   * They're construction geometry, created before the base and the features. A runtime without a
   * kernel can't make geometry, so its contexts have none.
   */
  runFeatures(
    steps: readonly FeatureStep[],
    options: {
      readonly base?: Uint8Array;
      readonly connectors?: readonly PickedConnector[];
      /** Called with the context after each step, before the next one runs. */
      readonly after?: (context: FsValue, index: number) => void;
      /** Leave out a step that faults and go on, to see what else would; otherwise the run ends. */
      readonly skipFaults?: boolean;
    } = {},
  ): PartStudioRun {
    const context = this.newContext(steps.some((step) => step.id !== undefined));
    const model = modelOf(context);
    if (options.base) {
      if (!model.oc)
        throw new Error(
          "A base model needs the geometry kernel; use FeatureScriptRuntime.withGeometry().",
        );
      model.geometry = importStep(model.oc, model.geometry, options.base, BASE_FEATURE_ID);
    }
    if (options.connectors?.length) {
      if (!model.oc)
        throw new Error(
          "Picked points need the geometry kernel; use FeatureScriptRuntime.withGeometry().",
        );
      model.geometry = addConnectors(model.oc, model.geometry, options.connectors);
    }
    const results: FeatureRun[] = [];
    let geometryBeforeLast = model.geometry;
    for (const [index, step] of steps.entries()) {
      geometryBeforeLast = model.geometry;
      const result = this.runStep(context, step, index);
      results.push(result);
      if (result.fault && !options.skipFaults) break;
      options.after?.(context, index);
    }
    return {
      features: results,
      geometry: model.oc ? model.geometry : null,
      geometryBeforeLast: model.oc ? geometryBeforeLast : null,
      oc: model.oc,
    };
  }

  /** A context holding the default features; `exact` when it replays a Part Studio. */
  private newContext(exact: boolean): FsValue {
    const context = this.callStd("context.fs", "newContext");
    const model = modelOf(context);
    model.exact = exact;
    if (model.oc)
      this.callStd("defaultFeatures.fs", "addDefaultFeatures", [
        context,
        this.stdValue("units.fs", "meter"),
      ]);
    return context;
  }

  /** Runs one step in `context`. Whatever a step that faults got done is undone. */
  private runStep(context: FsValue, step: FeatureStep, index: number): FeatureRun {
    const model = modelOf(context);
    model.startPicks();
    const before = model.snapshot();
    // Start each replayed feature on a fresh range so an extra sketch region won't renumber
    // later parts. Round up from the next free id: a large feature can spill into more ranges,
    // and inserting a variable that creates no geometry doesn't use up a range.
    if (step.id !== undefined && model.oc) {
      const range = 1_000_000;
      const next = Math.ceil(model.geometry.next / range) * range;
      if (next !== model.geometry.next) model.geometry = { ...model.geometry, next };
    }
    const consoleStart = this.interpreter.console.length;
    const noticesStart = this.interpreter.notices.length;
    const id = this.callStd("context.fs", "makeId", [step.id ?? `Feature${index + 1}`]);
    let fault: RunFault | null = null;
    const start = model.exact ? forked(context) : null;
    const run = (on: FsValue) =>
      this.interpreter.callFunction(
        this.interpreter.topLevelValue(step.module, step.feature),
        step.id === undefined
          ? [on, id, step.definition ?? FsMap.empty]
          : [on, this.callStd("context.fs", "newId")],
      );
    try {
      run(context);
      if (start && model.waysAsked.size) this.checkWays(context, start, id, run, step.isStd);
    } catch (error) {
      if (error instanceof FsFault)
        fault = { reason: error.reason, message: error.message, stack: error.fsStack };
      else if (error instanceof FsThrow)
        fault = {
          reason: "internal",
          message: `Uncaught: ${formatValue(error.value)}`,
          stack: error.stack,
        };
      else throw error;
    }
    // A fault skips std's own rollback; undo what the feature got done the same way.
    if (fault)
      model.undoFeature(
        before,
        start && this.interpreter.ranSavedStudio ? modelOf(start) : undefined,
      );
    const status = model.status(id);
    const statusType = untag(status.getField("statusType"));
    const statusEnum = untag(status.getField("statusEnum"));
    const message = untag(status.getField("statusMsg"));
    const faulty = untag(status.getField("faultyParameters"));
    return {
      status: fault
        ? "ERROR"
        : statusType === "INFO" || statusType === "WARNING" || statusType === "ERROR"
          ? statusType
          : "OK",
      statusEnum: typeof statusEnum === "string" ? statusEnum : null,
      message: typeof message === "string" ? message : null,
      faultyParameters: Array.isArray(faulty)
        ? faulty.map(untag).filter((name) => typeof name === "string")
        : [],
      errorEntities: featureDisplay(model, id).errorEntities,
      undrawnErrorEntities: featureDisplay(model, id).undrawnErrorEntities,
      manipulators: featureDisplay(model, id).manipulators,
      variables: model.variables(),
      console: this.interpreter.console.slice(consoleStart),
      fault,
      exceptions: this.interpreter.notices
        .slice(noticesStart)
        // A rethrown error (`catch (error) { ...; throw error; }`) is the same value caught
        // again; keep it once, where it was first thrown.
        .filter(
          (notice, i, notices) =>
            typeof notice.value !== "object" ||
            notices.findIndex((other) => other.value === notice.value) === i,
        )
        .map((notice) => ({
          message: thrownMessage(notice.value),
          stack: notice.stack,
        })),
    };
  }

  /**
   * Stops a feature that asked which way something runs that only Onshape's kernel knows, unless it
   * comes out the same from `start` with any of them taken the other way round.
   */
  private checkWays(
    context: FsValue,
    start: FsValue,
    id: FsValue,
    run: (context: FsValue) => FsValue,
    isStd = false,
  ) {
    const model = modelOf(context);
    const [consoleEnd, noticesEnd] = [
      this.interpreter.console.length,
      this.interpreter.notices.length,
    ];
    const stop = (): never => {
      throw new FsFault("unsupported-builtin", UNKNOWN_WAY, []);
    };
    const outcome = (one: ModelContext) => untag(one.status(id).getField("statusType"));
    // Taken the other way round, it may ask about others, which then have to be tried as well.
    const asked = new Map<string, boolean>();
    let saved = this.interpreter.ranSavedStudio;
    const note = (one: ModelContext) => {
      saved ||= this.interpreter.ranSavedStudio;
      // A saved function can combine all the directions even when a standard
      // feature ran it. Only the standard library alone can use samples.
      const sample = isStd && !saved;
      for (const [id, inPick] of one.waysAsked)
        asked.set(id, inPick || !sample || asked.get(id) === true);
    };
    note(model);
    /** What it comes to with some of them turned round; null when that's something else. */
    const comesTo = (turned: ReadonlySet<string>) => {
      const again = forked(start);
      const other = modelOf(again);
      other.turned = turned;
      try {
        run(again);
        note(other);
        return outcome(other) === outcome(model)
          ? sameResult(model.oc!, modelOf(start), model, other, saved)
          : null;
      } catch (error) {
        if (!(error instanceof FsFault || error instanceof FsThrow)) throw error;
        return null;
      } finally {
        this.interpreter.ranSavedStudio ||= saved;
        this.interpreter.console.length = consoleEnd;
        this.interpreter.notices.length = noticesEnd;
      }
    };
    const tried = new Set<string>();
    const nameOf = (turned: ReadonlySet<string>) => [...turned].toSorted().join();
    for (;;) {
      const sets = turnings(asked);
      if (!sets) return stop();
      const next = sets.find((turned) => !tried.has(nameOf(turned)));
      if (!next) break;
      tried.add(nameOf(next));
      const same = comesTo(next);
      // A connector may have two ways to point, but no more.
      if (!same || (same.frames.size && asked.size > 1)) return stop();
      model.noteUnknownWays(same.turned);
      model.noteUnsureOperations(same.operations);
      model.noteUnsureFaces(same.faces);
      model.geometry = updateEntities(model.geometry, [...same.frames.keys()], (entity) => ({
        ...entity,
        frame: { ...entity.frame!, other: same.frames.get(entity.id)! },
      }));
      model.geometry = updateEntities(model.geometry, [...same.notes.keys()], (entity) => ({
        ...entity,
        attributes: entity.attributes.map((attribute, i) =>
          same.notes.get(entity.id)!.includes(i) ? { ...attribute, unsure: true } : attribute,
        ),
      }));
    }
  }

  /**
   * The module that replays a feature list, and its features (see `featureListModule`). What std's
   * dialogs say about an input holds here too: which take one pick, and what type each is (see
   * `dialogOf`).
   */
  readFeatureList(
    list: FeatureListJson,
    references?: SketchReferences,
    studios?: ReadonlyMap<string, FeatureStudio>,
  ) {
    const scope = this.load("studio/scope.fs", SCOPE);
    return featureListModule(
      list,
      {
        isEnum: (name) => this.loader.lookup(scope, name).some((found) => found.kind === "enum"),
        dialog: (featureType) => {
          let dialog = this.dialogs.get(featureType);
          if (!dialog) {
            dialog = dialogOf(this.loader, scope, featureType);
            this.dialogs.set(featureType, dialog);
          }
          return dialog;
        },
      },
      references,
      studios,
    );
  }
  private readonly dialogs = new Map<string, Dialog>();

  // Studios share one module loader. Two picks with the same path would run the first query twice.
  private nextPick = 0;

  /** Evaluate a dialog quantity against the variables left by a rebuild.
   * Use the same restricted input grammar and unit checks as a feature. */
  dialogQuantity(
    context: FsValue,
    expression: string,
    kind: "distance" | "count" | "angle",
  ): number | null {
    if (!expression || expression.length > 512) return null;
    try {
      const module = this.load(
        `studio/quantity${this.nextPick++}.fs`,
        `${SCOPE}export const read = function(context is Context) { return ${quantity(expression)}; };\n`,
      );
      const read = this.interpreter.topLevelValue(module, "read");
      const value = untag(this.interpreter.callFunction(read, [forked(context)]));
      if (kind === "count")
        return typeof value === "number" && Number.isInteger(value) ? value : null;
      if (!(value instanceof FsMap)) return null;
      const unit = untag(value.getField("unit"));
      const magnitude = value.getField("value");
      const angle = kind === "angle";
      return unit instanceof FsMap &&
        unit.size === 1 &&
        unit.getField(angle ? "radian" : "meter") === 1 &&
        typeof magnitude === "number" &&
        Math.abs(magnitude) <= (angle ? (100_000 * Math.PI) / 180 : 500)
        ? magnitude
        : null;
    } catch {
      return null;
    }
  }

  /** A Part Studio to rebuild again and again as its feature list changes (see `PartStudio`). */
  partStudio(): PartStudio {
    return new PartStudio((sources) => {
      if (!sources.length) return this.studioEngine();
      // Never give saved code the editor's file resolver or the runtime's
      // mutable module cache. Reuse the geometry kernel, as for normal edits.
      const isolated = new FeatureScriptRuntime({
        oc: this.oc,
        stdDir: this.options.stdDir ?? STD_DIR,
        ...(this.options.maxSteps !== undefined && { maxSteps: this.options.maxSteps }),
      });
      return isolated.studioEngine(sources);
    });
  }

  private studioEngine(sources: readonly CustomFeatureSource[] = []): StudioEngine {
    const studios = new Map<string, FeatureStudio>();
    // A generated alias is the only part interpolated into executable text.
    // Retain the same module and type identities for every warm suffix.
    for (const [i, { namespace, source, imports = [] }] of sources.entries()) {
      if (!namespace || sources.some((s, j) => i !== j && s.namespace === namespace)) continue;
      const alias = `custom${i}`;
      const path = `studio/${alias}.fs`;
      const libraries = new Map(
        imports.map((lib) => [studioImport(path, lib.path, lib.version), lib.source] as const),
      );
      if (libraries.size !== imports.length) continue;
      this.loader.useSources(libraries);
      try {
        const module = this.loader.load(path, source, path);
        studios.set(namespace, {
          alias,
          namespace,
          dialog: (name) => dialogOf(this.loader, module, name),
        });
      } catch (error) {
        if (!(error instanceof ModuleLoadError || error instanceof RangeError)) throw error;
        this.loader.unload((name) => name === path || name.startsWith(path + "/"));
      }
    }
    const start = this.newContext(true);
    // A saved pick takes only the empty root id. Keep its query value
    // for the next rebuild, but always resolve it in the requested model.
    let previous = new Map<string, FsValue>();
    let picks = new Map<string, FsValue>();
    return {
      start,
      load: (list, references) => {
        previous = picks;
        picks = new Map();
        this.loader.unload(
          (path) => path.startsWith("studio/") && !this.loader.isSavedStudio(path),
        );
        const { source, features } = this.readFeatureList(list, references, studios);
        return { module: this.load("studio/features.fs", source), features };
      },
      run: (context, step, index) => {
        this.interpreter.console.length = 0;
        this.interpreter.notices.length = 0;
        return this.runStep(context, step, index);
      },
      find: (context, query) => {
        let input = picks.get(query) ?? previous.get(query);
        if (input === undefined) {
          const module = this.load(
            `studio/pick${this.nextPick++}.fs`,
            `${SCOPE}export const pick = function(id is Id) { return ${pickText(query)}; };\n`,
          );
          const pick = this.interpreter.topLevelValue(module, "pick");
          const root = this.callStd("context.fs", "newId");
          input = this.interpreter.callFunction(pick, [root]);
        }
        picks.set(query, input);
        const found = this.callStd("query.fs", "evaluateQuery", [context, input]);
        return (untag(found) as readonly FsValue[]).map((one) =>
          String(untag((untag(one) as FsMap).getField("transientId"))),
        );
      },
    };
  }
}
