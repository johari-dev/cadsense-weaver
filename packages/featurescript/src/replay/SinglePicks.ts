import type { ModuleInstance, ModuleLoader } from "../runtime/Modules.ts";
import type { MapLiteral, Statement } from "../syntax/Ast.ts";

/**
 * What an input that takes one pick does with it, which says when several things come to the same:
 * `ONE` takes the thing itself, `PLANE` only the plane it lies in, `DIRECTION` only the way it faces.
 */
export type SinglePick = "ONE" | "PLANE" | "DIRECTION";

/** Bounds and reference planes: std takes any face for them, and uses the plane of a flat one. */
const BY_PLANE =
  /^((start|end|secondDirection)Bound(ing)?Entity|startOffsetEntity|limitEntity|neutralPlane)/;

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
  const read = new Set<object>();
  const statement = (
    node: Statement,
    module: ModuleInstance,
    annotations: readonly MapLiteral[],
  ): void => {
    switch (node.kind) {
      case "Block":
        for (const one of node.body) statement(one, module, []);
        return;
      case "If":
        statement(node.consequent, module, []);
        if (node.alternate) statement(node.alternate, module, []);
        return;
      case "ForIn":
        return statement(node.body, module, []);
      case "Annotated":
        return statement(node.statement, module, [...annotations, node.annotation]);
      case "ExpressionStatement": {
        const { expression } = node;
        if (expression.kind === "Call" && expression.callee.kind === "Identifier") {
          for (const called of loader.lookup(module, expression.callee.name))
            if (
              called.kind === "callable" &&
              called.node.kind === "Predicate" &&
              !read.has(called)
            ) {
              read.add(called);
              statement(called.node.body, called.module, []);
            }
          return;
        }
        if (expression.kind !== "Is" || expression.value.kind !== "Member") return;
        const input = expression.value.property;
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
