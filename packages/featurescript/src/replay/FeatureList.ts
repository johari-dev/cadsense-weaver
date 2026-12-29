import { centripetal } from "../geometry/FitSpline.ts";
import type { Dialog, SinglePick } from "./SinglePicks.ts";
import type { Expression } from "../syntax/Ast.ts";
import { parseExpression, parseModule } from "../syntax/Parser.ts";
import { sourceFile } from "../syntax/Source.ts";

/**
 * A Part Studio's feature list, as Onshape's `/features` returns it, turned into FeatureScript this
 * runtime can run. Only the fields used here are typed; `btType` ends in a version number, so
 * types are told apart by the name before it.
 */
export interface FeatureListJson {
  readonly features: readonly FeatureJson[];
}
export interface FeatureJson {
  readonly btType: string;
  readonly featureId: string;
  readonly featureType: string;
  readonly name: string;
  readonly namespace: string;
  readonly suppressed: boolean;
  readonly parameters: readonly ParameterJson[];
  /** Features Onshape made for this one, run just before it: a point a sketch snapped to. */
  readonly subFeatures?: readonly FeatureJson[];
  readonly entities?: readonly SketchEntityJson[];
  readonly constraints?: readonly SketchConstraintJson[];
}
export interface ParameterJson {
  readonly btType: string;
  readonly parameterId: string;
  readonly namespace?: string;
  readonly enumName?: string;
  readonly value?: unknown;
  readonly expression?: string;
  readonly isInteger?: boolean;
  readonly units?: string;
  readonly queries?: readonly QueryJson[];
  readonly items?: readonly { readonly parameters: readonly ParameterJson[] }[];
  readonly featureIds?: readonly string[];
}
export interface QueryJson {
  readonly btType: string;
  readonly queryString?: string | null;
  readonly deterministicIds?: readonly string[];
  /** A sketch region pick's sketch, and whether to leave out regions inside others. */
  readonly featureId?: string;
  readonly filterInnerLoops?: boolean;
}
interface SketchEntityJson {
  readonly btType: string;
  readonly entityId: string;
  readonly isConstruction: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly startParam?: number;
  readonly endParam?: number;
  readonly geometry?: { readonly btType: string } & Readonly<Record<string, unknown>>;
  /** What a spline says of its points and handles. */
  readonly parameters?: readonly ParameterJson[];
}
interface SketchConstraintJson {
  readonly entityId: string;
  readonly constraintType: string;
  readonly parameters: readonly ParameterJson[];
}

/** Something in the feature list this can't turn into FeatureScript, so the feature can't replay. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown and caught inside this synchronous module.
class UnreplayableError extends Error {
  /** See {@link ReplayFeature.isFinal}. */
  readonly isFinal: boolean;
  constructor(message: string, isFinal = false) {
    super(message);
    this.isFinal = isFinal;
  }
}
const unreplayable = (what: string): never => {
  throw new UnreplayableError(`${what} is not supported locally yet.`);
};
/** For what this has no way to build, however it's written. */
const unbuildable = (what: string): never => {
  throw new UnreplayableError(`${what} can't be built on this computer yet.`, true);
};

/** `BTMParameterEnum-145` is a `ParameterEnum`; `BTPExpressionCall-240` an `ExpressionCall`. */
const kindOf = (node: { readonly btType: string }) => node.btType.replace(/^BT[MP]?|-\d+$/g, "");
const literal = (text: string) => JSON.stringify(text);
/** A name from the list, going into the source as code. */
const identifier = (name: unknown): string =>
  typeof name === "string" && /^[A-Za-z_]\w*$/.test(name)
    ? name
    : unreplayable(`The name ${literal(String(name))}`);

/** Whether an expression only names geometry: queries, ids and plain values. */
function onlyQueries(expression: Expression): boolean {
  switch (expression.kind) {
    case "Number":
    case "String":
    case "Boolean":
    case "Identifier":
      return true;
    case "Array":
      return expression.elements.every(onlyQueries);
    case "Binary":
      return onlyQueries(expression.left) && onlyQueries(expression.right);
    case "Member":
      return onlyQueries(expression.object);
    case "Unary":
      return onlyQueries(expression.operand);
    case "Call":
      return (
        expression.callee.kind === "Identifier" &&
        /^(q[A-Z]\w*|makeQuery|makeId|sketchEntityQuery|vector|normalize)$/.test(
          expression.callee.name,
        ) &&
        expression.args.every(onlyQueries)
      );
    default:
      return false;
  }
}
/** A query from the list, going into the source as code: one expression that can't do anything. */
function safeQuery(text: string): string {
  const { expression, diagnostics } = parseExpression(sourceFile("pick", text));
  return expression && diagnostics.length === 0 && onlyQueries(expression)
    ? text
    : unreplayable("A pick written this way");
}

// ------------------------------------------------------------------ sketch references

/**
 * The queries behind a sketch's references to other geometry, by `referenceKey`. The feature list
 * holds only transient ids for those; the queries are in the Part Studio's FeatureScript
 * representation, recorded with it.
 */
export type SketchReferences = ReadonlyMap<string, string>;
export const referenceKey = (featureId: string, constraintId: string, parameterId: string) =>
  `${featureId}/${constraintId}/${parameterId}`;

/** A node of the FeatureScript representation, a syntax tree. */
type Tree = { readonly btType: string } & Readonly<Record<string, unknown>>;
const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null && "btType" in value;
const children = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : isTree(value) ? Object.values(value) : [];
const nameOf = (value: unknown): string => {
  if (!isTree(value)) return "";
  if (kindOf(value) === "Identifier") return String(value["identifier"]);
  return nameOf(value["name"] ?? value["identifier"]);
};

/** Reads `skConstraint`'s `external*` queries out of a FeatureScript representation. */
export function sketchReferences(representation: unknown): SketchReferences {
  const references = new Map<string, string>();
  /** Saved picks by the variable the representation assigns each to. */
  const picks = new Map<string, string>();
  const print = (node: unknown): string => {
    if (!isTree(node)) return unreplayable("A sketch reference written this way");
    switch (kindOf(node)) {
      case "ExpressionCall":
        return `${nameOf(node["functionExpression"])}(${children(node["arguments"]).map(print).join(", ")})`;
      case "ExpressionVarReference":
        return picks.get(nameOf(node)) ?? nameOf(node);
      case "ExpressionAccess":
        return `${print(node["base"])}.${nameOf(node["accessor"])}`;
      case "ExpressionGroup":
        return `(${print(node["content"])})`;
      case "ExpressionOperator":
        return node["operator"] === "PLUS"
          ? `(${print(node["operand1"])} + ${print(node["operand2"])})`
          : unreplayable(`A sketch reference with ${String(node["operator"])}`);
      case "LiteralArray":
        return `[${children(node["value"]).map(print).join(", ")}]`;
      case "LiteralString":
        return String(node["text"]);
      case "LiteralNumber":
        return String(node["text"] || node["value"]);
      case "LiteralBoolean":
        return String(node["value"] === true);
      default:
        return unreplayable(`A sketch reference holding ${kindOf(node)}`);
    }
  };
  const text = (node: unknown): string | undefined =>
    isTree(node) && kindOf(node) === "LiteralString"
      ? (JSON.parse(String(node["text"])) as string)
      : undefined;
  const visit = (node: unknown, featureId: string): void => {
    let inside = featureId;
    if (isTree(node)) {
      const kind = kindOf(node);
      if (kind === "StatementCompressedQuery") {
        const saved = /^\s*(\w+)\s*=\s*(.*?);?\s*$/s.exec(String(node["query"]));
        if (saved) picks.set(saved[1]!, saved[2]!);
      } else if (kind === "StatementAssignment" && isTree(node["lvalue"]))
        // features.<feature id> = function(id) { ... }
        inside = nameOf(node["lvalue"]["accessor"]) || featureId;
      else if (kind === "ExpressionCall" && nameOf(node["functionExpression"]) === "skConstraint") {
        const [, id, definition] = children(node["arguments"]);
        for (const entry of isTree(definition) ? children(definition["entries"]) : []) {
          if (!isTree(entry)) continue;
          const parameterId = text(entry["key"]);
          if (parameterId?.startsWith("external"))
            references.set(
              referenceKey(featureId, text(id) ?? "", parameterId),
              print(entry["value"]),
            );
        }
      }
    }
    for (const child of children(node)) visit(child, inside);
  };
  visit(representation, "");
  return references;
}

// ------------------------------------------------------------------ parameters

const UNITS: Readonly<Record<string, string>> = {
  mm: "millimeter",
  cm: "centimeter",
  m: "meter",
  in: "inch",
  ft: "foot",
  yd: "yard",
  deg: "degree",
  rad: "radian",
};
const UNIT_NAMES = new Set(Object.values(UNITS));
/** Functions a dialog accepts that FeatureScript has under the same name: of one input, of two. */
const FUNCTIONS = new Set("sin cos tan asin acos atan sqrt abs floor ceil round".split(" "));
const PAIR_FUNCTIONS = new Set("atan2 min max".split(" "));

/**
 * An input's expression as Onshape's dialogs take it, in FeatureScript: a unit may follow its number
 * (`2.5 mm`, `(32/2) mm`), units have short names, and `#name` reads a variable. Anything else a dialog accepts
 * (`1 1/2 in`) stops the feature rather than being read as something it isn't.
 */
export function quantity(expression: string): string {
  const tokens = [
    ...expression.matchAll(
      /\s*(?:(?<number>(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|#(?<variable>[A-Za-z_]\w*)|(?<word>[A-Za-z_]\w*)|(?<sign>[-+*/^(),]))\s*/gy,
    ),
  ];
  if (tokens.length === 0 || tokens.map((token) => token[0]).join("") !== expression)
    return unreplayable(`The expression ${literal(expression)}`);
  /** Whether the last token ended a value a unit can follow: a number, `#name` or `(32/2)`. */
  let afterValue = false;
  /** The open parentheses, each with the commas it may still hold: those of the function before it. */
  const open: number[] = [];
  const parts = tokens.map(({ groups }, index) => {
    const { number, variable, word, sign } = groups!;
    const follows = afterValue;
    afterValue = number !== undefined || variable !== undefined || sign === ")";
    if (sign === "(")
      open.push(PAIR_FUNCTIONS.has(tokens[index - 1]?.groups?.["word"] ?? "") ? 1 : 0);
    if (sign === ")") open.pop();
    if (sign === "," && !(open.length && open[open.length - 1]!-- > 0))
      return unreplayable(`The expression ${literal(expression)}`);
    if (sign) return sign;
    const calls = !follows && tokens[index + 1]?.groups?.["sign"] === "(";
    if (word && calls && (FUNCTIONS.has(word) || PAIR_FUNCTIONS.has(word))) return word;
    // A number of its own, so a unit may follow it, but it may not follow a value or a unit.
    if (word === "PI" && !follows && tokens[index - 1]?.groups?.["word"] === undefined) {
      afterValue = true;
      return word;
    }
    if (word) {
      const unit = UNITS[word] ?? (UNIT_NAMES.has(word) ? word : undefined);
      if (!unit) return unreplayable(`${word} in the expression ${literal(expression)}`);
      return follows ? ` * ${unit}` : unit;
    }
    if (follows) return unreplayable(`The expression ${literal(expression)}`);
    return variable ? `getVariable(context, ${literal(variable)})` : number!;
  });
  return `(${parts.join("")})`;
}

/**
 * The Part Studio's own geometry by its transient id, which is the same in every Part Studio.
 * Onshape saves a sketch's ties to it as only that id. All other ids depend on the features before.
 */
const DEFAULT_GEOMETRY: Readonly<Record<string, string>> = {
  IB: `qCreatedBy(makeId("Origin"), EntityType.VERTEX)`,
  JCC: `qCreatedBy(makeId("Front"), EntityType.FACE)`,
  JDC: `qCreatedBy(makeId("Top"), EntityType.FACE)`,
  JEC: `qCreatedBy(makeId("Right"), EntityType.FACE)`,
};

const query = (json: QueryJson): string => {
  const given = json.queryString?.replace(/^\s*query\s*=\s*|\s*;\s*$/g, "");
  if (given) return safeQuery(given);
  // A new feature may name just the sketch. Onshape fills in this query when it's sent there.
  if (kindOf(json) === "IndividualSketchRegionQuery" && json.featureId)
    return `qSketchRegion(id + ${literal(json.featureId)}, ${json.filterInnerLoops === true})`;
  const defaults = (json.deterministicIds ?? []).map((id) => DEFAULT_GEOMETRY[id]);
  return defaults.length > 0 && defaults.every((found) => found !== undefined)
    ? `qUnion([${defaults.join(", ")}])`
    : unreplayable("A pick saved only as a transient id");
};
/** A pick as code, or null for one that isn't written in a way that can be read here. */
export const queryText = (json: QueryJson): string | null => {
  try {
    return query(json);
  } catch (error) {
    if (error instanceof UnreplayableError) return null;
    throw error;
  }
};
/**
 * A pick that stops the feature if it finds nothing when it's first used (see `QueryEnv.picked`).
 * `input` tells it from every other pick in the list: the feature, then the input within it.
 */
const picked = (input: string, text: string, index: number, asks?: Asks) =>
  `(mergeMaps(${text}, {"replayedPick" : ${literal(`${input} ${index + 1}`)}${asks ? `, "replayedAs" : "${asks.as}"${asks.each ? ', "replayedEach" : true' : ""}` : ""}}) as Query)`;

/** A query as a feature's input holds it, for resolving one before it's in a feature. */
export const pickText = (query: string) => picked("picked", safeQuery(query), 0);

/** What an input asks of its picks, if not just any. */
interface Asks {
  readonly as: SinglePick;
  /** std reads several picks one by one, in the order they come, instead of taking just one. */
  readonly each: boolean;
}
type AsksOf = (parameterId: string) => Asks | undefined;
/** A namespace is the saved reference. Only a generated alias goes into the module. */
export interface FeatureStudio {
  readonly alias: string;
  readonly namespace: string;
  readonly dialog: (name: string) => Dialog;
}
/** What the replay asks std about its features (see `FeatureScriptRuntime.readFeatureList`). */
export interface StdFeatures {
  readonly isEnum: (name: string) => boolean;
  readonly dialog: (featureType: string) => Dialog;
}
/**
 * Stops at a choice written with another enum's name than its input has. Onshape refuses the whole
 * feature then ("does not match its feature spec"). Inputs std has since dropped aren't in its dialog.
 */
function checkEnums(std: StdFeatures, { featureType, parameters }: FeatureJson): void {
  const { types } = std.dialog(featureType);
  const check = (parameter: ParameterJson): void => {
    for (const item of parameter.items ?? []) item.parameters.forEach(check);
    if (kindOf(parameter) !== "ParameterEnum") return;
    const wanted = [...(types.get(parameter.parameterId) ?? [])].filter(std.isEnum);
    if (wanted.length === 0 || wanted.includes(parameter.enumName ?? "")) return;
    const right = wanted.map(literal).join(" or ");
    throw new UnreplayableError(
      parameter.enumName
        ? `Input "${parameter.parameterId}" says its enumName is ${literal(parameter.enumName)}, but it's ${right}. Onshape refuses the feature like this.`
        : `Input "${parameter.parameterId}" has no enumName. It's ${right}.`,
    );
  };
  parameters.forEach(check);
}
/** Inputs of several picks that std reads one by one, so one pick may only find one thing. */
const ONE_BY_ONE: Readonly<Record<string, Readonly<Record<string, SinglePick>>>> = {
  cPlane: { entities: "ONE" },
  fitSpline: { vertices: "ONE" },
  transform: { transformLine: "ONE", transformDirection: "DIRECTION" },
};
const asksOf =
  (std: StdFeatures, { featureType, parameters }: FeatureJson): AsksOf =>
  (parameterId) => {
    const single = std.dialog(featureType).singlePicks.get(parameterId);
    if (single) return { as: single, each: false };
    const each = ONE_BY_ONE[featureType]?.[parameterId];
    // An offset plane goes by one plane; std raises its own error for more.
    const offset = parameters.some((p) => p.parameterId === "cplaneType" && p.value === "OFFSET");
    return each && !offset ? { as: each, each: true } : undefined;
  };
/**
 * std's sketch asks for "a single, planar entity". Several faces of one plane won't do: their edges
 * cut its regions, unless imprinting is off.
 */
const sketchAsks =
  ({ parameters }: FeatureJson): AsksOf =>
  (parameterId) =>
    parameterId === "sketchPlane"
      ? {
          as: parameters.some((p) => p.parameterId === "disableImprinting" && p.value === true)
            ? "PLANE"
            : "ONE",
          each: false,
        }
      : undefined;

/** `owner` says whose input it is: a feature's id, then a constraint or list item in it, by `/`. */
function parameterValue(
  parameter: ParameterJson,
  owner: string,
  reference: (parameterId: string) => string | undefined = () => undefined,
  asksFor: AsksOf = () => undefined,
  studio?: FeatureStudio,
): string {
  const input = `${owner}/${parameter.parameterId}`;
  switch (kindOf(parameter)) {
    case "ParameterEnum":
      if (parameter.namespace && parameter.namespace !== studio?.namespace)
        return unreplayable("An input from another document");
      return `${parameter.namespace && studio ? identifier(studio.alias) + "::" : ""}${identifier(parameter.enumName)}.${identifier(parameter.value)}`;
    case "ParameterBoolean":
      return typeof parameter.value === "boolean"
        ? String(parameter.value)
        : unreplayable(`An input that says neither true nor false (${parameter.parameterId})`);
    case "ParameterString":
      return typeof parameter.value === "string"
        ? literal(parameter.value)
        : unreplayable(`A text input without text (${parameter.parameterId})`);
    case "ParameterQuantity": {
      // The sketcher leaves out the expression of a count, such as a Bézier curve's degree.
      const { value: count, units } = parameter;
      const expression: unknown = parameter.expression ?? "";
      if (typeof expression !== "string") return unreplayable("An expression that isn't text");
      const value = quantity(
        expression === "" && units === "" && typeof count === "number" ? String(count) : expression,
      );
      return parameter.isInteger ? `roundWithinTolerance(${value})` : value;
    }
    case "ParameterQueryList": {
      const asks = asksFor(parameter.parameterId);
      const given = reference(parameter.parameterId);
      if (given !== undefined) return picked(input, safeQuery(given), 0, asks);
      const picks = (parameter.queries ?? []).map((pick, index) =>
        picked(input, query(pick), index, asks),
      );
      const all = `qUnion([${picks.join(", ")}])`;
      // One pick is all such an input takes, so together they may find only one thing too.
      return asks && !asks.each && picks.length > 1
        ? `(mergeMaps(${all}, {"replayedInput" : ${literal(input)}, "replayedAs" : "${asks.as}"}) as Query)`
        : all;
    }
    case "ParameterArray":
      return `[${(parameter.items ?? [])
        .map((item, index) =>
          definition(item.parameters, `${input}/${index + 1}`, undefined, [], asksFor, studio),
        )
        .join(", ")}]`;
    case "ParameterLookupTablePath":
      return `lookupTablePath({${Object.entries(parameter.value ?? {})
        .map(([key, value]) => `${literal(key)} : ${literal(String(value))}`)
        .join(", ")}})`;
    case "ParameterFeatureList":
      return `featureList({${(parameter.featureIds ?? [])
        .map((id) => `(id + ${literal(id)}) : function(id) { ${functionName(id)}(context, id); }`)
        .join(", ")}})`;
    default:
      return unreplayable(`An input of type ${kindOf(parameter)}`);
  }
}
const definition = (
  parameters: readonly ParameterJson[],
  owner: string,
  reference?: (parameterId: string) => string | undefined,
  extra: readonly string[] = [],
  asksFor?: AsksOf,
  studio?: FeatureStudio,
) =>
  `{${[
    ...parameters.map(
      (p) => `${literal(p.parameterId)} : ${parameterValue(p, owner, reference, asksFor, studio)}`,
    ),
    ...extra,
  ].join(", ")}}`;

// ------------------------------------------------------------------ sketches

/** The kinds of sketch entity, and of a sketch curve's geometry, there's no way to draw here. */
const UNDRAWN_ENTITIES = new Map([
  ["SketchTextEntity", "text"],
  ["SketchImageEntity", "an image"],
]);
const UNDRAWN_CURVES = new Map([["CurveGeometryConic", "a conic"]]);
const undrawn = (what: string) => unbuildable(`A sketch with ${what}`);
/** A kind that isn't known at all may just be misspelled, so the stop isn't final. */
const undrawnKind = (known: ReadonlyMap<string, string>, node: { readonly btType: string }) => {
  const words = known.get(kindOf(node));
  return words ? undrawn(words) : unreplayable(`A sketch element of type ${literal(node.btType)}`);
};

type Geometry = NonNullable<SketchEntityJson["geometry"]>;
const at = (x: unknown, y: unknown) =>
  Number.isFinite(x) && Number.isFinite(y)
    ? `vector(${String(x)}, ${String(y)}) * meter`
    : unreplayable("A sketch entity without a position");
/** A list of numbers a spline is given by. */
const numbersOf = (geometry: Geometry, field: string): number[] => {
  const list = geometry[field];
  return Array.isArray(list) && list.every((n): n is number => Number.isFinite(n))
    ? list
    : unreplayable(`A sketch spline without ${field}`);
};
type Point = readonly [number, number];
const pairsOf = (geometry: Geometry, field: string): Point[] => {
  const list = numbersOf(geometry, field);
  return list.length % 2 === 0
    ? Array.from({ length: list.length / 2 }, (_, i) => [list[2 * i]!, list[2 * i + 1]!] as const)
    : unreplayable(`A sketch spline with half a point in its ${field}`);
};
/** A point or line of a spline's own, which the sketcher draws with it. */
const partOf = (entity: SketchEntityJson, construction: boolean) =>
  `"construction" : ${construction}, "replayedShapes" : ${literal(entity.entityId)}`;
const pointsOf = (entity: SketchEntityJson, points: readonly Point[], construction: boolean) =>
  points.map(
    ([x, y], i) =>
      `skPoint(sketch, ${literal(`${entity.entityId}.${i}.internal`)}, {"position" : ${at(x, y)}, ${partOf(entity, construction)}});`,
  );
const lineOf = (entity: SketchEntityJson, name: string, start: Point, end: Point) =>
  `skLineSegment(sketch, ${literal(`${entity.entityId}.${name}`)}, {"start" : ${at(...start)}, "end" : ${at(...end)}, ${partOf(entity, true)}});`;
const ODD_RANGE = "A sketch spline whose startParam or endParam isn't a number";
const isWhole = (entity: SketchEntityJson) => kindOf(entity) === "SketchCurve";
/** Parameters closer than this are one: the sketcher ends a whole curve at 0.9999999999999999. */
const SAME_PARAMETER = 1e-12;

/**
 * A spline through points, as the sketcher keeps it: the points, and for an open one its derivative
 * at each end over a parameter from 0 to 1. Its handles say the same as those derivatives: they end
 * where the control points next to the ends are.
 */
function splineThroughPoints(entity: SketchEntityJson, geometry: Geometry): string {
  const parameters: unknown = entity.parameters ?? [];
  const isList = (list: unknown): list is readonly ParameterJson[] =>
    Array.isArray(list) &&
    list.every((one) =>
      (["btType", "parameterId"] as const).every(
        (field) => typeof (one as ParameterJson | null)?.[field] === "string",
      ),
    );
  if (!isList(parameters)) return unreplayable("A sketch spline with parameters written this way");
  const names = parameters.map(({ parameterId }) => parameterId);
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) return unreplayable(`A sketch spline with ${twice} written twice`);
  const said = (name: string) => parameters.find(({ parameterId }) => parameterId === name);
  const says = (name: string) => said(name)?.value;
  const points = pairsOf(geometry, "interpolationPoints");
  const inner = Object.entries(geometry["derivatives"] ?? {});
  const isInner = ([key, value]: readonly [string, unknown]) =>
    /^[1-9]\d*$/.test(key) &&
    Number(key) < points.length - 1 &&
    typeof value === "object" &&
    value !== null &&
    (!Array.isArray(value) || value.every(Number.isFinite)) &&
    Object.values(value).filter(Number.isFinite).length >= 2 &&
    Object.values(value).some((n) => Number.isFinite(n) && n !== 0);
  if (inner.length > 0)
    return inner.every(isInner)
      ? undrawn("a spline given a direction at a point between its ends")
      : unreplayable("A sketch spline with derivatives written this way");
  // The sketcher writes a count's value and leaves its expression empty. An agent may do the reverse.
  const countsIn = (name: string) => {
    const { expression, value } = said(name) ?? {};
    return [expression || undefined, value ?? undefined].flatMap((one) =>
      one === undefined
        ? []
        : [typeof one === "boolean" || typeof one === "object" ? NaN : Number(one)],
    );
  };
  const counts = countsIn("splinePointParamCount");
  const [stated] = counts;
  if (stated && Number.isInteger(stated) && stated > 0 && counts.every((one) => one === stated))
    return undrawn("a spline whose points have parameters of their own");
  if (counts.some((count) => count !== 0))
    return unreplayable("A sketch spline with a splinePointParamCount written this way");
  const closed = geometry["isPeriodic"] === true;
  if (closed !== isWhole(entity))
    return unreplayable(
      closed ? "A closed sketch spline with ends" : "An open sketch spline without ends",
    );
  const [first, last] = [points[0], points.at(-1)];
  if (!first || !last || points.length < (closed ? 3 : 2))
    return unreplayable("A sketch spline with so few points");
  const draw = (through: readonly Point[], ends = "") =>
    [
      `skFitSpline(sketch, ${literal(entity.entityId)}, {"points" : [${through.map((p) => at(...p)).join(", ")}], ${ends}"construction" : ${entity.isConstruction === true}});`,
      ...pointsOf(entity, points, false),
    ].join("\n    ");
  // Onshape takes a spline with only its points and end directions, but draws nothing: recorded, as a
  // sketch with a warning. Its own sketcher always writes these, in 3,500 public splines.
  const [counting, flagging] = [said("splinePointCount"), said("geometryIsPeriodic")];
  // An expression says it all, and the value beside it is 0 or the same.
  const [stating, repeating = 0] = countsIn("splinePointCount");
  const isCounted =
    counting !== undefined &&
    kindOf(counting) === "ParameterQuantity" &&
    stating === points.length &&
    [0, points.length].includes(repeating);
  const isFlagged =
    flagging !== undefined && kindOf(flagging) === "ParameterBoolean" && flagging.value === closed;
  const undrawnWithout = (missing: readonly string[]) => {
    if (missing.length > 0)
      throw new UnreplayableError(
        `Onshape may draw nothing for the sketch spline ${entity.entityId}, because it isn't written the way Onshape's sketcher does it. It needs ${missing.join(", and ")}.`,
      );
  };
  const counted = isCounted
    ? []
    : [
        `the parameter splinePointCount, once, saying ${points.length} (BTMParameterQuantity-147, "expression" : "${points.length}")`,
      ];
  if (closed) {
    // Closed ones often come without the flag.
    if (flagging !== undefined && !isFlagged)
      return unreplayable("A closed sketch spline whose geometryIsPeriodic doesn't say true");
    undrawnWithout(counted);
    return draw([...points, first]);
  }

  const { startParam = 0, endParam = 1 } = entity;
  if (![startParam, endParam].every(Number.isFinite)) return unreplayable(ODD_RANGE);
  if (Math.abs(startParam) > SAME_PARAMETER || Math.abs(endParam - 1) > SAME_PARAMETER)
    return unreplayable("Part of a sketch spline through points");
  if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-8)
    return unreplayable("A sketch spline that ends where it starts without being closed");
  const t = centripetal(points, false);
  const pair = (name: string): Point =>
    [`${name}X`, `${name}Y`].map((field) => geometry[field] ?? 0) as unknown as Point;
  const unhandled: string[] = [];
  const ends = (
    [
      ["start", first, t[1]! / 3],
      ["end", last, (t.at(-2)! - 1) / 3],
    ] as const
  ).map(([name, point, share]) => {
    const [x, y] = pair(`${name}Derivative`);
    if (!(Math.hypot(x, y) > 1e-8))
      throw new UnreplayableError(
        `The sketch spline ${entity.entityId} doesn't say how it runs at its ${name}. Set ${name}DerivativeX and ${name}DerivativeY: its derivative there in meters, over a parameter from 0 to 1.`,
      );
    const handle: Point = [point[0] + x * share, point[1] + y * share];
    const [x0, y0] = [geometry[`${name}HandleX`], geometry[`${name}HandleY`]];
    const isGiven =
      typeof x0 === "number" &&
      typeof y0 === "number" &&
      Number.isFinite(x0) &&
      Number.isFinite(y0);
    if (!isGiven || Math.hypot(x0 - handle[0], y0 - handle[1]) > 1e-7) {
      // Onshape fills in zeros where there are none.
      if (isGiven && (x0 !== 0 || y0 !== 0))
        throw new UnreplayableError(
          `The sketch spline ${entity.entityId} says two things about how it runs at its ${name}: its ${name}Handle isn't where its ${name}Derivative puts it, at (${handle.join(", ")}) meters. Make ${name}HandleX and ${name}HandleY that.`,
        );
      unhandled.push(
        `${name}HandleX and ${name}HandleY in its geometry, (${handle.join(", ")}) meters`,
      );
    }
    return { derivative: `"${name}Derivative" : ${at(x, y)}, `, point, handle };
  });
  undrawnWithout([
    ...counted,
    ...(isFlagged
      ? []
      : ["the parameter geometryIsPeriodic, once, saying false (BTMParameterBoolean-144)"]),
    ...unhandled,
  ]);
  const isDrawn = (i: number) =>
    says(".hasHandlesInSketch") === true &&
    says(`.${i === 0 ? 0 : points.length - 1}.hasInternalHandle`) === true;
  return [
    draw(points, ends.map(({ derivative }) => derivative).join("")),
    ...ends.flatMap(({ point, handle }, i) =>
      isDrawn(i)
        ? [lineOf(entity, `${i === 0 ? 0 : points.length - 1}.handle`, point, handle)]
        : [],
    ),
  ].join("\n    ");
}

/** A spline by its control points, or a Bézier curve, which the sketcher draws with its points. */
function splineByControlPoints(entity: SketchEntityJson, geometry: Geometry): string {
  if (geometry["isRational"] === true) return undrawn("a spline whose control points have weights");
  const id = literal(entity.entityId);
  const construction = `"construction" : ${entity.isConstruction === true}`;
  const [poles, knots] = [pairsOf(geometry, "controlPoints"), numbersOf(geometry, "knots")];
  const { degree } = geometry;
  if (
    typeof degree !== "number" ||
    !Number.isInteger(degree) ||
    degree < 1 ||
    poles.length <= degree ||
    knots.length !== poles.length + degree + 1
  )
    return unreplayable("A sketch spline with other knots than its degree and control points need");
  const [first, last] = [knots[degree]!, knots[poles.length]!];
  if (!(last > first)) return unreplayable("A sketch spline whose knots leave it no length");
  const isAt = (parameter: number, end: number) =>
    Math.abs(parameter - end) <= SAME_PARAMETER * (last - first);
  const { startParam = first, endParam = last } = entity;
  if (![startParam, endParam].every(Number.isFinite)) return unreplayable(ODD_RANGE);
  const [start, end] = [poles[0]!, poles.at(-1)!];
  const meets = Math.hypot(start[0] - end[0], start[1] - end[1]) < 1e-8;
  if (geometry["isBezier"] === true && (isWhole(entity) || meets))
    return unreplayable("A closed sketch Bézier curve");
  if (geometry["isPeriodic"] === true && !meets && isAt(startParam, first) && isAt(endParam, last))
    return unreplayable("A closed sketch spline whose ends aren't in one place");
  const isBezier =
    geometry["isBezier"] === true &&
    poles.length === degree + 1 &&
    knots.every((knot, i) => knot === (i <= degree ? first : last)) &&
    isAt(startParam, first) &&
    isAt(endParam, last);
  if (isBezier)
    return [
      `skBezier(sketch, ${id}, {"points" : [${poles.map((p) => at(...p)).join(", ")}], ${construction}});`,
      ...pointsOf(entity, poles, true),
      ...poles.slice(1).map((pole, i) => lineOf(entity, `cppolygon.${i}`, poles[i]!, pole)),
    ].join("\n    ");
  if (geometry["isBezier"] === true) return unreplayable("Part of a sketch Bézier curve");
  const isLoop = isWhole(entity);
  if (isLoop && geometry["isPeriodic"] !== true)
    return unreplayable("An open sketch spline without ends");
  const guess = [isLoop ? 1 : 0, 0, degree, poles.length, ...poles.flat(), ...knots];
  if (!isLoop)
    guess.push(
      isAt(startParam, first) ? first : startParam,
      isAt(endParam, last) ? last : endParam,
    );
  return `${isLoop ? "skSpline" : "skSplineSegment"}(sketch, ${id}, {${construction}});\n    skSetInitialGuess(sketch, {${id} : [${guess.join(", ")}]});`;
}

/** The call that draws one sketch entity where the feature list has it. */
function sketchEntity(entity: SketchEntityJson): string {
  const id = literal(entity.entityId);
  const construction = `"construction" : ${entity.isConstruction === true}`;
  if (kindOf(entity) === "SketchPoint")
    return `skPoint(sketch, ${id}, {"position" : ${at(entity.x, entity.y)}, ${construction}});`;
  const geometry = entity.geometry;
  if (!["SketchCurve", "SketchCurveSegment"].includes(kindOf(entity)))
    return undrawnKind(UNDRAWN_ENTITIES, entity);
  if (!geometry) return unreplayable("A sketch curve without geometry");
  const n = (field: string): number => {
    const value = geometry[field];
    return typeof value === "number" ? value : unreplayable(`A sketch curve without ${field}`);
  };
  const [start, end] = [entity.startParam ?? 0, entity.endParam ?? 0];
  const whole = isWhole(entity);
  const turned = geometry["clockwise"] === true ? `, "replayedClockwise" : true` : "";
  switch (kindOf(geometry)) {
    case "CurveGeometryLine": {
      const point = (t: number) => at(n("pntX") + t * n("dirX"), n("pntY") + t * n("dirY"));
      return `skLineSegment(sketch, ${id}, {"start" : ${point(start)}, "end" : ${point(end)}, ${construction}});`;
    }
    case "CurveGeometryCircle": {
      if (whole)
        return `skCircle(sketch, ${id}, {"center" : ${at(n("xCenter"), n("yCenter"))}, "radius" : ${n("radius")} * meter, ${construction}${turned}});`;
      // By Onshape's own numbers for it, which also say an arc turns clockwise.
      const guess = [
        n("xCenter"),
        n("yCenter"),
        n("xDir"),
        n("yDir"),
        n("radius"),
        geometry["clockwise"] === true ? 1 : -1,
        start,
        end,
      ];
      return `skArc(sketch, ${id}, {${construction}});\n    skSetInitialGuess(sketch, {${id} : [${guess.join(", ")}]});`;
    }
    case "CurveGeometryEllipse":
      if (whole)
        return `skEllipse(sketch, ${id}, {"center" : ${at(n("xCenter"), n("yCenter"))}, "majorAxis" : vector(${n("xDir")}, ${n("yDir")}), "majorRadius" : ${n("radius")} * meter, "minorRadius" : ${n("minorRadius")} * meter, ${construction}${turned}});`;
      // Whether its angles then count clockwise too, as an arc's do, was never recorded.
      if (turned) return undrawn("part of an ellipse that runs clockwise");
      if (![entity.startParam, entity.endParam].every(Number.isFinite))
        return unreplayable("Part of a sketch ellipse without a startParam and endParam");
      // Counterclockwise from start to end, whichever number is the larger. The kernel would take next to
      // nothing for all of it.
      const [turn, around] = [end - start, 2 * Math.PI];
      const isWholeTurn =
        turn > Math.PI && Math.abs(turn - Math.round(turn / around) * around) < 1e-9;
      if (!isWholeTurn && ((turn % around) + around) % around < 1e-6)
        return unreplayable("Part of a sketch ellipse that ends where it starts");
      const last = isWholeTurn ? start + around : end;
      // By Onshape's own numbers for it: the angles are the ellipse's parameter, from its major axis.
      return `skEllipticalArc(sketch, ${id}, {${construction}});\n    skSetInitialGuess(sketch, {${id} : [${[n("xCenter"), n("yCenter"), n("xDir"), n("yDir"), n("radius"), n("minorRadius"), start, last].join(", ")}]});`;
    case "CurveGeometryInterpolatedSpline":
      return splineThroughPoints(entity, geometry);
    case "CurveGeometrySpline":
    case "CurveGeometryControlPointSpline":
      return splineByControlPoints(entity, geometry);
    default:
      return undrawnKind(UNDRAWN_CURVES, geometry);
  }
}

function sketchBody(feature: FeatureJson, references: SketchReferences): string {
  const lines = [
    `const sketch = newSketch(context, id + ${literal(feature.featureId)}, ${definition(feature.parameters, feature.featureId, undefined, [], sketchAsks(feature))});`,
    ...(feature.entities ?? []).map(sketchEntity),
    ...(feature.constraints ?? []).map((constraint) => {
      const reference = (parameterId: string) =>
        references.get(referenceKey(feature.featureId, constraint.entityId, parameterId));
      const type = `"constraintType" : ConstraintType.${identifier(constraint.constraintType)}`;
      return `skConstraint(sketch, ${literal(constraint.entityId)}, ${definition(constraint.parameters, `${feature.featureId}/${constraint.entityId}`, reference, [type])});`;
    }),
    "skSolve(sketch);",
  ];
  return lines.join("\n    ");
}

// ------------------------------------------------------------------ features

const HEADER = `FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n\n`;

/** The generated function that runs a feature. */
export const functionName = (featureId: string) => `run_${featureId.replace(/\W/g, "_")}`;

/** One feature of the list: the function that runs it in the generated module, or why there's none. */
export interface ReplayFeature {
  readonly featureId: string;
  readonly name: string;
  readonly featureType: string;
  readonly unreplayable: string | null;
  /**
   * Whether it's unreplayable for what it is, such as a sketch with text, rather than for how it's
   * written: no other inputs would get it built here.
   */
  readonly isFinal: boolean;
  /** Its function in the module: everything of the feature that decides what it makes. */
  readonly source: string;
}

/**
 * The module that replays a feature list: one function per feature, each taking the context and the
 * id the Part Studio's features go under. Suppressed features are left out, as in Onshape.
 *
 * `std` tells whether std has an enum. A feature list keeps inputs that std has since replaced
 * (a revolve's `RevolveType`, next to the `fullRevolve` it reads now); those are left out.
 */
export function featureListModule(
  list: FeatureListJson,
  std: StdFeatures,
  references: SketchReferences = new Map(),
  studios: ReadonlyMap<string, FeatureStudio> = new Map(),
): { readonly source: string; readonly features: readonly ReplayFeature[] } {
  const current = (parameters: readonly ParameterJson[]) =>
    parameters.filter(
      (parameter) => kindOf(parameter) !== "ParameterEnum" || std.isEnum(parameter.enumName ?? ""),
    );
  const running = list.features.filter((feature) => !feature.suppressed);
  const named = new Map<string, number>();
  for (const { featureId } of running)
    named.set(functionName(featureId), (named.get(functionName(featureId)) ?? 0) + 1);
  const features = running.map((feature): ReplayFeature => {
    const { featureId, name, featureType } = feature;
    const written = (body: string) =>
      `export const ${functionName(featureId)} = function(context is Context, id is Id)\n{\n    ${body}\n};`;
    let body: string;
    let problem: string | null = null;
    let isFinal = false;
    let custom = false;
    try {
      // Neither function could be called, and which one others mean isn't certain.
      if (named.get(functionName(featureId))! > 1)
        unreplayable(`An id two features have (${literal(featureId)})`);
      const run = (one: FeatureJson): string => {
        const studio = one.namespace ? studios.get(one.namespace) : undefined;
        if (one.namespace && !studio)
          unbuildable(`A custom feature from another document (${one.featureType})`);
        if (studio) custom = true;
        const library = studio ? { ...std, dialog: studio.dialog } : std;
        checkEnums(library, one);
        return [
          ...(one.subFeatures ?? []).filter((sub) => !sub.suppressed).map(run),
          !studio && kindOf(one) === "Sketch"
            ? sketchBody(one, references)
            : `${studio ? identifier(studio.alias) + "::" : ""}${identifier(one.featureType)}(context, id + ${literal(one.featureId)}, ${definition(studio ? one.parameters : current(one.parameters), one.featureId, undefined, [], asksOf(library, one), studio)});`,
        ].join("\n    ");
      };
      body = run(feature);
      // A syntax error stops this feature; in the module it would stop them all.
      const { diagnostics } = parseModule(sourceFile("feature", `${HEADER}${written(body)}`));
      if (diagnostics.length) unreplayable("An input written this way");
    } catch (error) {
      if (error instanceof RangeError && custom) {
        problem = "The custom feature is too deeply nested.";
      } else {
        if (!(error instanceof UnreplayableError)) throw error;
        problem = error.message;
        isFinal = error.isFinal;
      }
      body = `throw ${literal(problem)};`;
    }
    // One function for both of two features with one id, which stops either.
    const again = running.findIndex(
      (one) => functionName(one.featureId) === functionName(featureId),
    );
    const source = running[again] === feature ? written(body) : "";
    return { featureId, name, featureType, unreplayable: problem, isFinal, source };
  });
  const imports = [...studios.values()]
    .map(({ alias }) => `${identifier(alias)}::import(path : "${alias}.fs", version : "1.0");\n`)
    .join("");
  return {
    source: `${HEADER}${imports}${features.map((feature) => feature.source).join("\n\n")}\n`,
    features,
  };
}
