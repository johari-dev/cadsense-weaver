/** Something that changed what the draft holds, by the draft's revision. */
export type RequestEvent =
  /** The draft at this revision is the one from before the request. */
  | { readonly _tag: "asked"; readonly revision: number }
  /** The user went back: this revision is the draft that was at `to`. */
  | { readonly _tag: "wentBack"; readonly revision: number; readonly to: number };

/**
 * The requests whose work is in the draft at `revision`, by the revision they began at. Going back
 * brings what the draft held then, so also requests that an earlier going back had taken out.
 */
export function requestsInDraft(
  events: ReadonlyArray<RequestEvent>,
  revision = Infinity,
): ReadonlySet<number> {
  let held = new Set<number>();
  // The first edit after going back starts from the very revision that going back made.
  const isLater = (event: RequestEvent) => (event._tag === "asked" ? 1 : 0);
  const inOrder = events.toSorted((a, b) => a.revision - b.revision || isLater(a) - isLater(b));
  for (const event of inOrder) {
    // The one that begins at a revision is not in that draft yet, but going back leads to it.
    if (event._tag === "asked" ? event.revision >= revision : event.revision > revision) continue;
    if (event._tag === "asked") held.add(event.revision);
    else if (event.to < event.revision) held = new Set(requestsInDraft(events, event.to));
  }
  return held;
}
