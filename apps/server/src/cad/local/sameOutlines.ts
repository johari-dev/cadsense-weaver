import type { OnshapeFeature } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import { sameJson } from "../mirror/featureList.ts";

// The same extrude may now be making a different part. A change to the size or position of
// an existing sketch entity keeps its id. Removing it and sketching another one does not.
const outlines = (features: ReadonlyArray<OnshapeFeature>) =>
  features
    .filter((feature) => feature.featureType === "newSketch")
    .map(({ featureId, entities }) => [
      featureId,
      Array.isArray(entities)
        ? entities.map((entity: unknown) =>
            Predicate.hasProperty(entity, "entityId") ? entity.entityId : entity,
          )
        : entities,
    ]);

export const sameOutlines = (
  before: ReadonlyArray<OnshapeFeature>,
  after: ReadonlyArray<OnshapeFeature>,
) => sameJson(outlines(before), outlines(after));
