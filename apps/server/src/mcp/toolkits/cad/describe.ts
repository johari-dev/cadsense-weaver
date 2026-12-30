import type { CadDraft, CadVariableStudio, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import {
  changeableStudioOf,
  expressionOf,
  uncertainNames,
  VARIABLE_REFERENCE,
} from "@t3tools/shared/cadVariables";
import type * as Schema from "effect/Schema";

import { allInputs, inputsOf, inputText, isObject, NOT_SHOWN, withoutNoise } from "./feature.ts";
import { quantitiesInUse } from "./requiredInputs.ts";

type Json = Schema.Json;

const MAX_SIZES = 6;
const MAX_CHANGES = 12;
/** Choices that say what a feature does, beside its sizes. */
const CHOICES = ["operationType", "endBound", "endStyleV2"];

export const firstFew = (items: ReadonlyArray<string>, max: number) =>
  items.length > max
    ? `${items.slice(0, max).join(", ")}, and ${items.length - max} more`
    : items.join(", ");

/** The sizes a person would name the feature by: its number fields in use, or a sketch's dimensions. */
export const sizesOf = (feature: OnshapeFeature): ReadonlyArray<string> => {
  const inUse = quantitiesInUse(feature);
  const topLevel = inputsOf(feature.parameters);
  const choices = CHOICES.flatMap((id) => {
    const value = topLevel.get(id)?.value;
    return typeof value === "string" ? [`${id}=${value}`] : [];
  });
  const sizes = allInputs(feature).flatMap(({ name, parameter: { parameterId, expression } }) =>
    typeof expression !== "string" ||
    // Where a sketch draws a dimension's label.
    String(parameterId).startsWith("label") ||
    (inUse !== null && topLevel.has(name) && !inUse.has(name))
      ? []
      : [`${name}=${expression}`],
  );
  return [...choices, ...sizes];
};

export const featureLine = (
  feature: OnshapeFeature,
  index: number,
  notes: ReadonlyArray<string>,
) => {
  const sizes = firstFew(sizesOf(feature), MAX_SIZES);
  const marks = [...(feature.suppressed === true ? ["suppressed"] : []), ...notes];
  const heading = `${index + 1}. ${feature.featureId} ${feature.featureType} "${shownName(feature)}"`;
  const text = [
    heading,
    ...(sizes === "" ? [] : [sizes]),
    ...(marks.length === 0 ? [] : [`[${marks.join(", ")}]`]),
  ].join(" ");
  return { text, feature, sizes, sizeStart: heading.length + 1 };
};

const textsOf = (feature: OnshapeFeature) =>
  new Map([
    ["name", shownName(feature)],
    ["suppressed", String(feature.suppressed === true)],
    ...allInputs(feature).flatMap(({ name, parameter }): ReadonlyArray<[string, string]> => {
      const text = inputText(parameter);
      return text === null ? [] : [[`input ${name}`, text]];
    }),
  ]);

const editsBetween = (before: OnshapeFeature, after: OnshapeFeature) => {
  const old = textsOf(before);
  const next = textsOf(after);
  const edits = [...new Set([...old.keys(), ...next.keys()])].flatMap((key) => {
    const from = old.get(key);
    const to = next.get(key);
    return from === to
      ? []
      : [`${key.replace("input ", "")}: ${from ?? "none"} -> ${to ?? "none"}`];
  });
  return edits.length === 0 ? "picks or geometry changed" : firstFew(edits, MAX_CHANGES);
};

/** Where else a table's sizes can be used. The user has to hear of it before they send. */
const usersOf = ({ usedBy }: CadVariableStudio) =>
  usedBy === undefined
    ? "other Part Studios may use it too"
    : usedBy.length === 0
      ? "no other Part Studio uses it"
      : `also available in ${firstFew(usedBy, MAX_CHANGES)}`;

/** A row restored to its synced value disappears from variableChanges. Compare both drafts. */
export const sizeChanges = (
  { variableStudios, variableChanges }: Pick<CadDraft, "variableStudios" | "variableChanges">,
  previous: CadDraft["variableChanges"] = [],
) => {
  const rows = (changes: CadDraft["variableChanges"]) =>
    new Map(changes.map((row) => [`${row.elementId} ${row.name}`, row]));
  const from = rows(previous);
  const to = rows(variableChanges);
  return [...new Map([...to, ...from])].flatMap(([key, { elementId, name }]) => {
    const studio = variableStudios.find((one) => one.elementId === elementId);
    const row = studio?.variables.find((one) => one.name === name);
    if (!studio || !row) return [];
    const before = from.get(key)?.expression ?? row.expression;
    const after = to.get(key)?.expression ?? row.expression;
    return before === after ? [] : [{ studio, row, before, after }];
  });
};

export const sizeChangeLines = (draft: CadDraft, previous?: CadDraft["variableChanges"]) =>
  sizeChanges(draft, previous).map(
    ({ studio, row, before, after }) =>
      `Set #${row.name} in Variable Studio "${studio.name}" (${usersOf(studio)}): ${before} -> ${after}`,
  );

export const featureChangeLines = (draft: Pick<CadDraft, "baseFeatures" | "operations">) => {
  const { baseFeatures, operations } = draft;
  const base = new Map(baseFeatures.map((feature) => [feature.featureId, feature]));
  return operations.map((operation) => {
    if (operation._tag === "delete-feature") {
      const deleted = base.get(operation.featureId);
      return `Deleted "${deleted === undefined ? operation.featureId : shownName(deleted)}"`;
    }
    const { feature } = operation;
    const before = base.get(feature.featureId);
    return operation._tag === "add-feature" || before === undefined
      ? `Added ${feature.featureType} "${shownName(feature)}" ${firstFew(sizesOf(feature), MAX_SIZES)}`.trim()
      : `Edited "${shownName(before)}" ${editsBetween(before, feature)}`;
  });
};

/** The draft against Onshape's last synced list, one line for each value and each feature. */
export const changeLines = (draft: CadDraft): ReadonlyArray<string> => [
  ...sizeChangeLines(draft),
  ...featureChangeLines(draft),
];

interface VariableRows {
  /** Says which table the rows are of, and what a change there means. Null for the part's own. */
  readonly header: string | null;
  readonly place: string;
  readonly rows: ReadonlyArray<{ readonly name: string; readonly text: string }>;
}

/** Rows that can only be read. */
const listedRows = (draft: CadDraft, table: CadDraft["variableTables"][number], from: string) => {
  const uncertain = uncertainNames(draft, table);
  return table.variables.map((row) => {
    const notes = [
      `from ${from}`,
      "not editable here",
      ...(row.expression === null ? ["Onshape does not say how it is worked out"] : []),
      ...(uncertain.has(row.name) ? ["may change with the draft's new values"] : []),
    ];
    return {
      name: row.name,
      text: `#${row.name}: ${expressionOf(row) ?? "no value"} (${notes.join(", ")})`,
    };
  });
};

/** Keep a document's own words on one line and separate from the value and editability notes. */
const sizeDescription = (value: Json | undefined) => {
  const text = typeof value === "string" ? value.trim().replaceAll(/\s+/g, " ") : "";
  return text ? " " + JSON.stringify(text.length > 80 ? text.slice(0, 80) + "…" : text) : "";
};

const assignedName = (feature: OnshapeFeature) => {
  if (feature.featureType !== "assignVariable") return undefined;
  const name = inputsOf(feature.parameters).get("name")?.value;
  return typeof name === "string" ? name : undefined;
};

/** Every variable there is, from the draft and not from the last sync, by where it comes from. */
const variableRows = (draft: CadDraft, used: ReadonlySet<string>): ReadonlyArray<VariableRows> => {
  const own = draft.workingFeatures.flatMap((feature) => {
    const name = assignedName(feature);
    return name === undefined ? [] : [{ name, feature }];
  });
  const fromFeatures = new Set([...draft.baseFeatures, ...draft.workingFeatures].map(assignedName));
  const isOwn = (name: string) =>
    own.some((one) => one.name === name && one.feature.suppressed !== true);
  const shared = draft.variableStudios.map((studio): VariableRows => {
    const inPart = new Set(
      draft.variableTables
        .filter((table) => changeableStudioOf(table) === studio.elementId)
        .flatMap((table) => table.variables.map(({ name }) => name)),
    );
    return {
      header: `Variable Studio "${studio.name}" (${studio.elementId}), ${usersOf(studio)}. Its sizes, for set_variable:`,
      place: `"${studio.name}"`,
      rows: studio.variables
        .map(({ name, expression: before, description }) => {
          const change = draft.variableChanges.find(
            (one) => one.elementId === studio.elementId && one.name === name,
          );
          const notes = [
            `in "${studio.name}"`,
            ...(change === undefined ? [] : [`${before} in Onshape`]),
            ...(isOwn(name)
              ? ["but this part sets its own"]
              : inPart.has(name)
                ? []
                : ["not in this part, so its features cannot use it"]),
          ];
          return {
            name,
            preferred: used.has(name) && inPart.has(name),
            text: `#${name}: ${change?.expression ?? before} (${notes.join(", ")})${sizeDescription(description)}`,
          };
        })
        .sort((a, b) => Number(b.preferred) - Number(a.preferred)),
    };
  });
  const fixed = draft.variableTables.filter((table) => {
    const elementId = changeableStudioOf(table);
    const isListed = draft.variableStudios.some((studio) => studio.elementId === elementId);
    return table.variableStudioReference && !isListed;
  });
  return [
    {
      header: null,
      place: "this part",
      rows: own.map(({ name, feature }) => ({
        name,
        text: `#${name}: ${firstFew(sizesOf(feature), MAX_SIZES)} (feature ${feature.featureId})`,
      })),
    },
    ...shared,
    ...fixed.map((table) => ({
      header: null,
      place: "a Variable Studio that is not editable here",
      rows: listedRows(draft, table, "a Variable Studio"),
    })),
    ...draft.variableTables
      .filter((table) => !table.variableStudioReference)
      .map((table) => ({
        header: null,
        place: "this part, from no variable feature",
        // The table is as old as the last sync, so it still has the ones that the draft has deleted.
        rows: listedRows(draft, table, "Onshape").filter(({ name }) => !fromFeatures.has(name)),
      })),
  ];
};

/**
 * The variables with `wanted` in their line or their table's, or all of them. Each table keeps its header
 * and gets its share of `max` lines, so that a long one hides no other.
 */
export const variableLines = (
  draft: CadDraft,
  wanted: string,
  max: number,
  page: ReadonlyArray<ReturnType<typeof featureLine>>,
  maxText: number,
): ReadonlyArray<string> => {
  const used = new Set<string>();
  const local = new Set<string>();
  for (const { feature, sizes, sizeStart } of wanted ? [] : page) {
    if (feature.suppressed) continue;
    for (const match of sizes.matchAll(VARIABLE_REFERENCE)) {
      // A clipped name is neither a visible reference nor a reference to its prefix.
      if (sizeStart + match.index + match[0].length > maxText) break;
      if (!local.has(match[1]!)) used.add(match[1]!);
    }
    // A local assignment can itself read the shared size it shadows.
    const name = assignedName(feature);
    if (name !== undefined) local.add(name);
  }
  const isExact = ({ name }: { readonly name: string }) =>
    name.toLowerCase() === wanted.replace(/^#/, "");
  const found = variableRows(draft, used).flatMap((group) => {
    const isAll = group.header?.toLowerCase().includes(wanted) ?? false;
    const rows = group.rows.filter(({ text }) => isAll || text.toLowerCase().includes(wanted));
    return rows.length === 0
      ? []
      : [{ ...group, rows: [...rows.filter(isExact), ...rows.filter((row) => !isExact(row))] }];
  });
  const share = Math.max(2, Math.floor(max / found.length) - 2);
  return found
    .toSorted((a, b) => Number(b.rows.some(isExact)) - Number(a.rows.some(isExact)))
    .flatMap(({ header, place, rows }) => [
      ...(header === null ? [] : [header]),
      ...rows.slice(0, share).map(({ text }) => text),
      ...(rows.length > share
        ? [`${rows.length - share} more in ${place}, not shown. Use \`search\`.`]
        : []),
    ]);
};

const PAGE_LENGTH = 16_000;
const LISTS = ["parameters", "entities", "constraints", "subFeatures"] as const;

const OWN_FIELDS_LENGTH = 4_000;

const note = (length: number) => `${length} characters, too long to show. It stays as it is.`;

/** An item too long to show, with what is needed to recognize it. */
const shortened = (item: Json): Json => {
  const { length } = JSON.stringify(item);
  if (length <= PAGE_LENGTH) return item;
  const ids = Object.entries(isObject(item) ? item : {}).filter(
    ([key, value]) =>
      ["btType", "parameterId", "entityId", "featureId"].includes(key) &&
      typeof value === "string" &&
      value.length < 200,
  );
  return { ...Object.fromEntries(ids), [NOT_SHOWN]: note(length) };
};

/** The feature's fields beside its lists. They share one small budget; the rest get a note. */
const ownFields = (feature: OnshapeFeature): Readonly<Record<string, Json>> => {
  let left = OWN_FIELDS_LENGTH;
  return Object.fromEntries(
    Object.entries(feature)
      .filter(([key]) => !LISTS.some((list) => list === key))
      .map(([key, value]) => {
        const shown = withoutNoise(value);
        const { length } = JSON.stringify(shown);
        if (length > left) return [key, { [NOT_SHOWN]: note(length) }];
        left -= length;
        return [key, shown];
      }),
  );
};

/**
 * One feature as JSON, in pages small enough for an agent's context. A page has only the lists it
 * shows items of, so a missing list means "on another page", not "empty".
 */
export const featurePage = (feature: OnshapeFeature, cursor: number) => {
  const items = LISTS.flatMap((list) => {
    const value = feature[list];
    return Array.isArray(value)
      ? value.map((item: Json) => ({ list, item: shortened(withoutNoise(item)) }))
      : [];
  });
  let end = cursor;
  for (let length = 0; end < items.length; end += 1) {
    length += JSON.stringify(items[end]?.item).length;
    if (length > PAGE_LENGTH && end > cursor) break;
  }
  const page = items.slice(cursor, end);
  return {
    feature: {
      ...(cursor === 0 ? ownFields(feature) : { featureId: feature.featureId, name: feature.name }),
      ...Object.fromEntries(
        LISTS.flatMap((list) => {
          const shown = page.flatMap((entry) => (entry.list === list ? [entry.item] : []));
          return shown.length === 0 ? [] : [[list, shown]];
        }),
      ),
    },
    nextCursor: end < items.length ? end : null,
  };
};
