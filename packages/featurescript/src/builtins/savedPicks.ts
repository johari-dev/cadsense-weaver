import { readSavedPick, SavedPickError, type SavedValue } from "../geometry/SavedPick.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import { FsMap, FsTagged, untag, type FsValue } from "../runtime/Value.ts";
import { idOf } from "./geometryArgs.ts";
import { stdEnum, stdType } from "./std.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

/**
 * A saved pick's value as the query std's `makeQuery` would build. Queries are marked `savedPick`:
 * they must come out as exactly what was picked, where std's own `makeQuery` calls ask for
 * everything an operation made (see PickQuery.ts). Ids go under `root`, the Part Studio's.
 */
function unpacked(call: BuiltinCall, value: SavedValue, root: readonly string[]): FsValue {
  if (typeof value !== "object") return value;
  const inside = (item: SavedValue) => unpacked(call, item, root);
  switch (value.kind) {
    case "parts":
      return value.parts.join(".");
    case "array":
      return value.items.map(inside);
    case "map":
      return FsMap.fromEntries([...value.entries].map(([key, item]) => [key, inside(item)]));
    case "tagged": {
      const { tag, value: held } = value;
      if (tag === "EntityType" && typeof held === "string")
        return stdEnum(call, "query.fs", "EntityType", held);
      if (tag === "Id" && typeof held === "object" && held.kind === "array")
        return new FsTagged(stdType(call, "context.fs", "Id"), [
          ...root,
          ...held.items.flatMap((item) =>
            typeof item === "object" && item.kind === "parts" ? item.parts : [String(item)],
          ),
        ]);
      // Several picks saved as one: a union of them, which std writes as `qUnion` does.
      if (tag === "QueryType" && held === "UNION")
        return stdEnum(call, "query.fs", "QueryType", held);
      const map = inside(held);
      if (tag === "Query" && map instanceof FsMap && map.getField("queryType") instanceof FsTagged)
        return Array.isArray(untag(map.getField("subqueries")))
          ? new FsTagged(stdType(call, "query.fs", "Query"), map)
          : call.unsupported("A saved union without its picks is not supported locally yet.");
      if (tag === "Query" && map instanceof FsMap)
        return new FsTagged(stdType(call, "query.fs", "Query"), map.set("savedPick", true));
      return call.unsupported(`A saved pick holding a ${tag} is not supported locally yet.`);
    }
  }
}

export const SAVED_PICK_BUILTINS = {
  /** std's `qCompressed(version, query, root)`. */
  unpackQuery: ([version, packed, root], call) => {
    if (untag(version) !== 1)
      return call.unsupported(`Saved picks of version ${String(untag(version))} aren't known.`);
    try {
      return unpacked(call, readSavedPick(String(untag(packed))), idOf(root));
    } catch (error) {
      if (error instanceof SavedPickError)
        return call.unsupported(`A saved pick can't be read: ${error.message}.`);
      throw error;
    }
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;
