import type * as Schema from "effect/Schema";

type Json = Schema.Json;
type Feature = { readonly name: string; readonly [key: string]: Json };

/**
 * Onshape reads the name of a feature as a template: `#depth` shows the value of that parameter, `?` appears
 * where the feature has none, and `##` shows a `#`. Weaver keeps such a name exactly as Onshape has it, and
 * makes one only from what somebody writes in a draft.
 *
 * These are the templates Onshape gives by itself. Some show a value that is in no parameter.
 */
const VARIABLE_TEMPLATES = new Map<Json | undefined, string>([
  ["assignVariable", "###name = #value"],
  ["queryVariable", "###name"],
]);
const ONSHAPE_TEMPLATES = new Map<Json | undefined, string>([
  ...VARIABLE_TEMPLATES,
  ["hole", "#featureName"],
  ["nameEntity", "Name #entityName"],
  ["routingCurve", "Routing curve (#curveLength)"],
]);

const parametersOf = ({ parameters }: Feature) =>
  new Map(
    (Array.isArray(parameters) ? parameters : []).flatMap((one: Json) =>
      typeof one === "object" && one !== null && "parameterId" in one
        ? [[String(one.parameterId), one] as const]
        : [],
    ),
  );

const variableIn = (feature: Feature) => {
  if (!VARIABLE_TEMPLATES.has(feature.featureType)) return null;
  const name = parametersOf(feature).get("name")?.value;
  return typeof name === "string" && name !== "" ? name : null;
};

/** The name of a feature for people. What it shows of a parameter stays a `#depth`. */
export const shownName = (feature: Feature): string => {
  const isTemplate = feature.name === VARIABLE_TEMPLATES.get(feature.featureType);
  const variable = isTemplate ? variableIn(feature) : null;
  return variable === null ? feature.name.replaceAll("##", "#") : `#${variable}`;
};

/**
 * Whether a variable has the name Weaver sent before it knew of templates. Onshape shows it as `?`, unless
 * the variable is called like one of its own parameters.
 */
export const isOldVariable = (feature: Feature): boolean => {
  const variable = variableIn(feature);
  return variable !== null && feature.name === `#${variable}`;
};

/** Whether a variable's feature is called like the variable, with or without a `#`. */
export const isNamedAfterVariable = (feature: Feature): boolean =>
  isOldVariable(feature) || feature.name === variableIn(feature);

/** The template that makes Onshape show a name as somebody wrote it. A variable gets Onshape's own. */
export const templateOf = (feature: Feature): string => {
  const template = ONSHAPE_TEMPLATES.get(feature.featureType);
  if (template === undefined) return feature.name.replaceAll("#", "##");
  return isNamedAfterVariable(feature) || feature.name === template
    ? template
    : feature.name.replaceAll("#", "##");
};

const wordsIn = (template: string) =>
  [...template.matchAll(/##|#(\w+)/g)].flatMap(([, word]) => (word === undefined ? [] : [word]));

/** Whether Onshape would show only `?` for what this name, read as a template, asks for. */
export const showsNoValue = (feature: Feature): boolean => {
  const known = new Set([
    ...parametersOf(feature).keys(),
    ...wordsIn(ONSHAPE_TEMPLATES.get(feature.featureType) ?? ""),
  ]);
  const words = wordsIn(feature.name);
  return words.length > 0 && !words.some((word) => known.has(word));
};
