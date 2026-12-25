import type { OnshapeFeature } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

type Json = Schema.Json;
type JsonObject = { readonly [key: string]: Json };

/**
 * Onshape reads a feature's name as a template: `#depth` stands for the value of that parameter, `?` appears
 * when there is none, and `##` is a real `#`. This is its own template for a variable, shown as
 * "#rib = 5 mm".
 */
const VARIABLE_TEMPLATE = "###name = #value";

const parametersOf = ({ parameters }: JsonObject) =>
  new Map(
    (Array.isArray(parameters) ? parameters : []).flatMap((one: Json) =>
      typeof one === "object" && one !== null && "parameterId" in one
        ? [[one.parameterId, one] as const]
        : [],
    ),
  );

const nameIn = ({ name }: JsonObject) => (typeof name === "string" ? name : "");

/** Whether a part of the name stands for a parameter the feature has. */
const hasPlaceholder = (feature: JsonObject) => {
  const parameters = parametersOf(feature);
  return [...nameIn(feature).matchAll(/##|#(\w+)/g)].some(([, id]) => parameters.has(id ?? null));
};

/**
 * A feature's name as the user reads it, which is how Weaver keeps names. It takes a name from Onshape, one
 * from a draft, or one that is plain already. A name that shows a parameter stays the template it is.
 */
export const plainName = (feature: JsonObject): string => {
  const name = nameIn(feature);
  if (feature.featureType === "assignVariable") {
    const variable = parametersOf(feature).get("name")?.value;
    const isItsOwn = name === VARIABLE_TEMPLATE || name === variable || /^#\w+$/.test(name);
    if (typeof variable === "string" && variable !== "" && isItsOwn) return `#${variable}`;
  }
  return hasPlaceholder(feature) ? name : name.replaceAll("##", "#");
};

/** A feature from Onshape, with the name as the user reads it. */
export const withPlainName = (feature: OnshapeFeature): OnshapeFeature => ({
  ...feature,
  name: plainName(feature),
});

/**
 * A feature with the name that makes Onshape show what the user reads in Weaver. `before` is the feature
 * it replaces, if there is one: a name that is still the same may show a parameter on purpose.
 */
export const withTemplateName = (
  feature: OnshapeFeature,
  before: OnshapeFeature | null,
): OnshapeFeature => {
  const { name } = feature;
  const variable = parametersOf(feature).get("name")?.value;
  if (feature.featureType === "assignVariable" && plainName(feature) === `#${String(variable)}`)
    return { ...feature, name: VARIABLE_TEMPLATE };
  // Onshape names a hole "#featureName", also when somebody copies it.
  const isMeant = /^#\w+$/.test(name) || (before !== null && before.name === name);
  if (hasPlaceholder(feature) && isMeant) return feature;
  return { ...feature, name: name.replaceAll("#", "##") };
};
