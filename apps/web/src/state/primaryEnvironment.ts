import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";

/** The app's own server, or null until it is known. It is the only environment. */
export const primaryEnvironmentIdAtom = Atom.make((get) => {
  const [environmentId] = get(environmentCatalog.catalogValueAtom).entries.keys();
  return environmentId ?? null;
}).pipe(Atom.withLabel("web-primary-environment-id"));
