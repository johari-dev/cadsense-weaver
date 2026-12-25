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

/** Whether Onshape shows a `?` in the name, as in all that Weaver sent before it knew of templates. */
export const showsNoValue = (feature: Feature): boolean => {
  const parameters = parametersOf(feature);
  return [...feature.name.matchAll(/##|#(\w+)/g)].some(
    ([, id]) => id !== undefined && !parameters.has(id) && !(isVariable(feature) && id === "value"),
  );
};

/** The template that makes Onshape show the name as somebody wrote it. A variable gets Onshape's own. */
export const templateOf = (feature: Feature): string => {
  const { name } = feature;
  const variable = variableIn(feature);
  const isItsOwn =
    name === VARIABLE_TEMPLATE ||
    name === variable ||
    name === `#${variable}` ||
    // Named after what the variable was called before.
    (/^#[A-Za-z_]\w*$/.test(name) && showsNoValue(feature));
  return variable !== null && isItsOwn ? VARIABLE_TEMPLATE : name.replaceAll("#", "##");
};
