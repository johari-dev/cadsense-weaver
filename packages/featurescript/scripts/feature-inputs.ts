// oxlint-disable effecttsgo/node-builtin-import -- a generator run by hand; synchronous Node APIs keep it small.
/**
 * Writes which inputs each std feature needs, read from the preconditions in `std`, for the agent
 * tools' draft check. Run it by hand after vendoring a new std, then format:
 *
 *   node packages/featurescript/scripts/feature-inputs.ts && vp fmt apps/server/src/mcp/toolkits/cad
 */
import * as NodeFS from "node:fs";

import { parseModule, sourceFile, type Expression, type Statement } from "../src/index.ts";

const STD = new URL("../std/", import.meta.url);
const OUTPUT = new URL(
  "../../../apps/server/src/mcp/toolkits/cad/featureInputs.generated.json",
  import.meta.url,
);

/** True, false, or null when it cannot be decided from the inputs alone. */
type Condition =
  | null
  | readonly ["is", field: string, value: string | boolean]
  | readonly ["set", field: string]
  | readonly ["not", Condition]
  | readonly ["and" | "or", Condition, Condition];
type Rule =
  | readonly ["input", id: string, kind: string, enumName?: string]
  /** Declared, but the value is not checked. */
  | readonly ["unchecked", id: string]
  /** Rules for every item of a list input. */
  | readonly ["each", list: string, readonly Rule[]]
  | readonly ["if", Condition, readonly Rule[], readonly Rule[]];
type Default = string | boolean | null;

const QUANTITIES = new Set(["isLength", "isAngle", "isInteger", "isReal"]);
const KINDS: Readonly<Record<string, string>> = {
  Query: "query",
  boolean: "boolean",
  string: "string",
  array: "array",
  LookupTablePath: "lookup",
  FeatureList: "features",
};

const files = NodeFS.readdirSync(STD)
  .filter((name) => name.endsWith(".fs"))
  .map((name) => {
    const file = sourceFile(name, NodeFS.readFileSync(new URL(name, STD), "utf8"));
    return parseModule(file).module.declarations;
  });
const declarations = files.flat();
const enums = new Map<string, readonly string[]>();
const exportedStrings = new Map<string, string>();
const strings = new Map<string, string>();
/** Predicates that take only a definition, under whatever name each gives it. */
const predicates = new Map<string, { readonly body: Statement; readonly definition: string }>();
for (const declaration of declarations) {
  if (declaration.kind === "Enum")
    enums.set(
      declaration.name,
      declaration.members.map((member) => member.name),
    );
  if (declaration.exported && declaration.kind === "Const" && declaration.value.kind === "String")
    exportedStrings.set(declaration.name, declaration.value.value);
  if (declaration.kind === "Predicate") {
    const [definition, ...others] = declaration.params;
    if (definition && others.length === 0)
      predicates.set(declaration.name, { body: declaration.body, definition: definition.name });
  }
}

/** `definition.x`, `definition["x"]` or `definition[X]` as `x`. */
const fieldOf = (expression: Expression | undefined, definition: string): string | null => {
  if (expression?.kind !== "Member" && expression?.kind !== "Index") return null;
  if (expression.object.kind !== "Identifier" || expression.object.name !== definition) return null;
  if (expression.kind === "Member") return expression.property;
  if (expression.index.kind === "String") return expression.index.value;
  return expression.index.kind === "Identifier"
    ? (strings.get(expression.index.name) ?? exportedStrings.get(expression.index.name) ?? null)
    : null;
};

/** `Enum.MEMBER`, `true` or `false`. */
const literalOf = (expression: Expression): string | boolean | null =>
  expression.kind === "Boolean"
    ? expression.value
    : expression.kind === "Member" &&
        expression.object.kind === "Identifier" &&
        enums.has(expression.object.name)
      ? expression.property
      : null;

const predicateOf = (expression: Expression, definition: string) => {
  if (expression.kind !== "Call" || expression.callee.kind !== "Identifier") return null;
  const [argument] = expression.args;
  return argument?.kind === "Identifier" && argument.name === definition
    ? (predicates.get(expression.callee.name) ?? null)
    : null;
};

const conditionOf = (expression: Expression, definition: string): Condition => {
  const field = fieldOf(expression, definition);
  if (field !== null) return ["is", field, true];
  if (expression.kind === "Unary" && expression.operator === "!")
    return ["not", conditionOf(expression.operand, definition)];
  if (expression.kind === "Binary") {
    const { operator, left, right } = expression;
    if (operator === "&&")
      return ["and", conditionOf(left, definition), conditionOf(right, definition)];
    if (operator === "||")
      return ["or", conditionOf(left, definition), conditionOf(right, definition)];
    const compared = fieldOf(left, definition);
    if (compared !== null && right.kind === "Undefined") {
      if (operator === "!=") return ["set", compared];
      if (operator === "==") return ["not", ["set", compared]];
    }
    const value = literalOf(right);
    if (compared === null || value === null) return null;
    if (operator === "==") return ["is", compared, value];
    if (operator === "!=") return ["not", ["is", compared, value]];
    return null;
  }
  const predicate = predicateOf(expression, definition);
  if (predicate?.body.kind !== "Block") return null;
  return predicate.body.body
    .map((statement) =>
      statement.kind === "ExpressionStatement"
        ? conditionOf(statement.expression, predicate.definition)
        : null,
    )
    .reduce((all, next) => ["and", all, next]);
};

const rulesOf = (
  statement: Statement | null,
  definition: string,
  quantities?: Map<string, string>,
): readonly Rule[] => {
  switch (statement?.kind) {
    case "Block":
      return statement.body.flatMap((inner) => rulesOf(inner, definition, quantities));
    case "Annotated":
      return rulesOf(statement.statement, definition, quantities);
    case "If": {
      const then = rulesOf(statement.consequent, definition, quantities);
      const otherwise = rulesOf(statement.alternate, definition, quantities);
      return then.length + otherwise.length === 0
        ? []
        : [["if", conditionOf(statement.test, definition), then, otherwise]];
    }
    case "ForIn": {
      // A list item's fields are not inputs on the feature itself.
      const list = fieldOf(statement.iterable, definition);
      const rules = list === null ? [] : rulesOf(statement.body, statement.value);
      return list === null || rules.length === 0 ? [] : [["each", list, rules]];
    }
    case "ExpressionStatement": {
      const { expression } = statement;
      const predicate = predicateOf(expression, definition);
      if (predicate) return rulesOf(predicate.body, predicate.definition, quantities);
      if (expression.kind === "Is") {
        const id = fieldOf(expression.value, definition);
        const { name } = expression.type;
        if (id === null) return [];
        if (enums.has(name)) return [["input", id, "enum", name]];
        return KINDS[name] === undefined ? [["unchecked", id]] : [["input", id, KINDS[name]]];
      }
      if (expression.kind === "Call" && expression.callee.kind === "Identifier") {
        const id = fieldOf(expression.args[0], definition);
        if (id === null) return [];
        if (QUANTITIES.has(expression.callee.name)) {
          const kind = expression.callee.name;
          if (quantities?.has(id) && quantities.get(id) !== kind)
            throw new Error(`Conflicting quantity declarations for ${id}`);
          quantities?.set(id, kind);
          return [["input", id, "quantity"]];
        }
        return [["unchecked", id]];
      }
      return [];
    }
    default:
      return [];
  }
};

const enumNames = (rules: readonly Rule[]): readonly string[] =>
  rules.flatMap((rule) => {
    if (rule[0] === "if") return [...enumNames(rule[2]), ...enumNames(rule[3])];
    if (rule[0] === "each") return enumNames(rule[2]);
    return rule[0] === "unchecked" || rule[3] === undefined ? [] : [rule[3]];
  });

/** Selections a file's code refuses to find empty: the `x` in `verifyNonemptyQuery(_, _, "x", _)`. */
const verifiedSelections = (node: unknown): readonly string[] => {
  if (typeof node !== "object" || node === null) return [];
  const inner = Object.values(node).flatMap(verifiedSelections);
  const call = node as Partial<Extract<Expression, { kind: "Call" }>>;
  const name = call.args?.[2];
  return call.kind === "Call" &&
    call.callee?.kind === "Identifier" &&
    call.callee.name === "verifyNonemptyQuery" &&
    name?.kind === "String"
    ? [name.value, ...inner]
    : inner;
};

const featuresIn = (file: (typeof files)[number]) => {
  // Private constants such as FILLET_WIDTH mean different fields in different modules.
  strings.clear();
  const names = new Map<string, string>();
  for (const declaration of file) {
    if (declaration.kind === "Const" && declaration.value.kind === "String")
      strings.set(declaration.name, declaration.value.value);
    if (
      !declaration.annotations.some((annotation) =>
        annotation.entries.some(
          ({ key }) => key.kind === "String" && key.value === "Feature Type Name",
        ),
      )
    )
      continue;
    if (declaration.kind === "Const") names.set(declaration.name, declaration.name);
    // Some standard features (transform and sphere) wrap a private definition in a public function.
    if (declaration.kind === "Function" && declaration.body.body.length === 1) {
      const [call] = declaration.body.body;
      if (
        call?.kind === "ExpressionStatement" &&
        call.expression.kind === "Call" &&
        call.expression.callee.kind === "Identifier"
      )
        names.set(call.expression.callee.name, declaration.name);
    }
  }
  return file.flatMap((declaration) => {
    if (declaration.kind !== "Const" || declaration.value.kind !== "Call") return [];
    const { callee, args } = declaration.value;
    const [lambda, defaults] = args;
    const name = names.get(declaration.name);
    if (
      callee.kind !== "Identifier" ||
      !["defineFeature", "defineSheetMetalFeature"].includes(callee.name) ||
      lambda?.kind !== "Lambda" ||
      lambda.precondition?.kind !== "Block" ||
      !name
    )
      return [];
    const filledIn: Record<string, Default> = {};
    if (defaults?.kind === "Map")
      for (const { key, value } of defaults.entries)
        if (key.kind === "String") filledIn[key.value] = literalOf(value);
    const quantities = new Map<string, string>();
    const rules = rulesOf(lambda.precondition, "definition", quantities);
    const text = JSON.stringify(rules);
    const selections = [...new Set(verifiedSelections(file))].filter((id) =>
      text.includes(`["input","${id}","query"]`),
    );
    return [
      [
        name,
        {
          defaults: filledIn,
          rules,
          selections,
          ...(quantities.size && { quantities: Object.fromEntries(quantities) }),
        },
      ] as const,
    ];
  });
};
const features = files.flatMap(featuresIn);

const used = new Set(features.flatMap(([, { rules }]) => enumNames(rules)));
NodeFS.writeFileSync(
  OUTPUT,
  `${JSON.stringify({
    enums: Object.fromEntries([...enums].filter(([name]) => used.has(name))),
    features: Object.fromEntries(features),
  })}\n`,
);
