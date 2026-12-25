import type * as Schema from "effect/Schema";

type Json = Schema.Json;
type Feature = { readonly name: string; readonly [key: string]: Json };

/**
 * Onshape reads the name of a feature as a template: `#depth` shows the value of that parameter, `?` appears
 * where the feature has none, and `##` shows a `#`. Weaver keeps such a name exactly as Onshape has it, and
 * makes one only from what somebody writes in a draft.
 */
const VARIABLE_TEMPLATE = "###name = #value";

const parametersOf = ({ parameters }: Feature) =>
  new Map(
    (Array.isArray(parameters) ? parameters : []).flatMap((one: Json) =>
      typeof one === "object" && one !== null && "parameterId" in one
        ? [[String(one.parameterId), one] as const]
        : [],
    ),
  );

const isVariable = ({ featureType }: Feature) => featureType === "assignVariable";
const variableIn = (feature: Feature) => {
  const name = isVariable(feature) ? parametersOf(feature).get("name")?.value : undefined;
  return typeof name === "string" && name !== "" ? name : null;
};

/** The name of a feature for people. What it shows of a parameter stays a `#depth`. */
export const shownName = (feature: Feature): string => {
  const variable = feature.name === VARIABLE_TEMPLATE ? variableIn(feature) : null;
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

/** Other names Onshape gives by itself. Some show a value that is in no parameter. */
const ONSHAPE_TEMPLATES = new Set([
  VARIABLE_TEMPLATE,
  "#featureName",
  "Name #entityName",
  "Routing curve (#curveLength)",
]);

/** The template that makes Onshape show a name as somebody wrote it. A variable gets Onshape's own. */
export const templateOf = (feature: Feature): string =>
  isOldVariable(feature) || feature.name === variableIn(feature)
    ? VARIABLE_TEMPLATE
    : ONSHAPE_TEMPLATES.has(feature.name)
      ? feature.name
      : feature.name.replaceAll("#", "##");
