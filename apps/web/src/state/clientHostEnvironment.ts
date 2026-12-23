import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const clientHostEnvironmentAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => environmentId !== null && get(primaryEnvironmentIdAtom) === environmentId),
);
