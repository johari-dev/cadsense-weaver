import type { ModuleInstance, ModuleLoader } from "../runtime/Modules.ts";
import type { Expression, MapLiteral, Statement } from "../syntax/Ast.ts";

/**
 * What an input that takes one pick does with it, which says when several things come to the same:
 * `ONE` takes the thing itself, `PLANE` only the plane it lies in, `DIRECTION` only the way it faces.
 */
export type SinglePick = "ONE" | "PLANE" | "DIRECTION";

/** Bounds and reference planes: std takes any face for them, and uses the plane of a flat one. */
const BY_PLANE =
  /^((start|end|secondDirection)Bound(ing)?Entity|startOffsetEntity|limitEntity|neutralPlane)/;

/** The text each parameter of a predicate stands for, where it's known. */
type Names = ReadonlyMap<string, string | undefined>;

/** What the replay needs of a std feature's dialog, by input. */
export interface Dialog {
  /** The inputs that take one pick (`"MaxNumberOfPicks" : 1`). */
  readonly singlePicks: ReadonlyMap<string, SinglePick>;
  /** The types an input is declared as (`definition.endBound is BoundingType`), usually one. */
  readonly types: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * A std feature's {@link Dialog}, wherever an input is declared: in the feature's own precondition,
 * in the predicates that calls, or in an array's items.
 */
export function dialogOf(loader: ModuleLoader, scope: ModuleInstance, featureType: string): Dialog {
  const found = new Map<string, SinglePick>();
  const types = new Map<string, Set<string>>();
  const read = new Set<string>();
  const constants = new Map<Expression, string | undefined>();
  /**
   * The text an expression stands for, if it's known without running it. `names` holds what a
   * predicate was called with: std declares a size's tolerance inputs as `definition[field ~
   * TOLERANCE_TYPE]`, for the `field` it's given.
   */
  const textOf = (node: Expression, module: ModuleInstance, names: Names): string | undefined => {
    if (node.kind === "String") return node.value;
    if (node.kind === "Binary" && node.operator === "~") {
      const [left, right] = [node.left, node.right].map((side) => textOf(side, module, names));
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (node.kind !== "Identifier") return undefined;
    if (names.has(node.name)) return names.get(node.name);
    const [slot, ...others] = loader.lookup(module, node.name);
    if (slot?.kind !== "const" || others.length) return undefined;
    const { value } = slot.node;
    if (!constants.has(value)) {
      // A cycle has no statically known text.
      constants.set(value, undefined);
      constants.set(value, textOf(value, slot.module, new Map()));
    }
    return constants.get(value);
  };
  const statement = (
    node: Statement,
    module: ModuleInstance,
    annotations: readonly MapLiteral[],
    names: Names = new Map(),
  ): void => {
    switch (node.kind) {
      case "Block":
        for (const one of node.body) statement(one, module, [], names);
        return;
      case "If":
        statement(node.consequent, module, [], names);
        if (node.alternate) statement(node.alternate, module, [], names);
        return;
      case "ForIn":
        return statement(node.body, module, [], names);
      case "Annotated":
        return statement(node.statement, module, [...annotations, node.annotation], names);
      case "ExpressionStatement": {
        const { expression } = node;
        if (expression.kind === "Call" && expression.callee.kind === "Identifier") {
          for (const called of loader.lookup(module, expression.callee.name)) {
            if (called.kind !== "callable" || called.node.kind !== "Predicate") continue;
            const given = new Map(
              called.node.params.map(({ name }, i) => {
                const argument = expression.args[i];
                return [name, argument && textOf(argument, module, names)] as const;
              }),
            );
            // Once for everything it's called with.
            const key = JSON.stringify([
              called.module.path,
              called.node.span.start,
              ...given.values(),
            ]);
            if (read.has(key)) continue;
            read.add(key);
            statement(called.node.body, called.module, [], given);
          }
          return;
        }
        if (expression.kind !== "Is") return;
        const { value } = expression;
        const input =
          value.kind === "Member"
            ? value.property
            : value.kind === "Index"
              ? textOf(value.index, module, names)
              : undefined;
        if (input === undefined) return;
        types.set(input, (types.get(input) ?? new Set<string>()).add(expression.type.name));
        const said = annotations
          .map(({ span }) => module.file.text.slice(span.start, span.end))
          .join();
        if (!/\bMaxNumberOfPicks"?\s*:\s*1\b/.test(said)) return;
        found.set(
          input,
          said.includes("ALLOWS_DIRECTION")
            ? "DIRECTION"
            : said.includes("ALLOWS_PLANE") || BY_PLANE.test(input)
              ? "PLANE"
              : "ONE",
        );
      }
    }
  };
  // std keeps the transform feature behind a function of that name.
  const name = featureType === "transform" ? "fTransform" : featureType;
  for (const { module } of loader.lookup(scope, featureType))
    for (const declaration of module.ast.declarations) {
      if (declaration.kind !== "Const" || declaration.name !== name) continue;
      // `defineFeature(function(...) precondition { ... } { ... })`, or its sheet metal kind.
      const lambda = declaration.value.kind === "Call" ? declaration.value.args[0] : undefined;
      if (lambda?.kind === "Lambda" && lambda.precondition?.kind === "Block")
        statement(lambda.precondition, module, []);
    }
  return { singlePicks: found, types };
}
