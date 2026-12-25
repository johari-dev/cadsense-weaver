import { expect, it } from "vite-plus/test";

import { type RequestEvent, requestsInDraft } from "./requestsInDraft.ts";

// Failures these guard against: work that was taken out still counts; work that came back does not;
// a request after going back is lost; going back twice in a row forgets one of the two.

const asked = (revision: number): RequestEvent => ({ _tag: "asked", revision });
const wentBack = (revision: number, to: number): RequestEvent => ({
  _tag: "wentBack",
  revision,
  to,
});
const held = (...events: ReadonlyArray<RequestEvent>) => [...requestsInDraft(events)];

it("takes out a request and all after it, and holds the next one", () => {
  expect(held(asked(1), asked(5), asked(9))).toEqual([1, 5, 9]);
  expect(held(asked(1), asked(5), asked(9), wentBack(12, 5))).toEqual([1]);
  expect(held(asked(1), asked(5), asked(9), asked(12), wentBack(12, 5))).toEqual([1, 12]);
});

it("brings back what the draft held when the present was kept", () => {
  // Back to before the second one, and then to the milestone that kept the draft of revision 11.
  const events = [asked(1), asked(5), asked(9), wentBack(12, 5), wentBack(13, 11)];
  expect(held(...events)).toEqual([1, 5, 9]);
  // A request made in between went out with that.
  const between = [asked(1), asked(5), wentBack(8, 5), asked(8), wentBack(11, 7)];
  expect(held(...between)).toEqual([1, 5]);
  expect(held(...between, wentBack(12, 10))).toEqual([1, 8]);
});

it("goes back twice in a row", () => {
  expect(held(asked(1), asked(5), asked(9), wentBack(12, 9), wentBack(13, 5))).toEqual([1]);
  expect(held(asked(1), asked(5), wentBack(8, 1), wentBack(9, 1))).toEqual([]);
});
