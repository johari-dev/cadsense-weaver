import { tokenize } from "./Lexer.ts";
import { parseModule } from "./Parser.ts";
import { sourceFile } from "./Source.ts";

// A namespaced import can refer to a blob or a Part Studio instead of a
// library. Recognize those uses without evaluating code or matching comments.
export function studioImports(text: string) {
  const file = sourceFile("studio", text);
  const { module } = parseModule(file);
  const data = new Set<string>();
  const { tokens } = tokenize(file);
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== "identifier" || tokens[i + 1]?.value !== "::") continue;
    const member = tokens[i + 2]?.value;
    if (member === "BLOB_DATA" || (member === "build" && tokens[i + 3]?.value !== "("))
      data.add(token.value);
  }
  return module.declarations.flatMap((one) =>
    one.kind === "Import" &&
    !one.namespace.some((name) => data.has(name)) &&
    !one.path.startsWith("onshape/std/")
      ? [{ path: one.path, version: one.version }]
      : [],
  );
}
