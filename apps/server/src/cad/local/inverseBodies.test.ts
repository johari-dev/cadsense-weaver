import { expect, it } from "vite-plus/test";
import { uncertainSources } from "./inverseBodies.ts";

const plate = { partId: "restored:1", name: "Plate", copyId: "copy:1" };
const fixed = { partId: "fixed", name: "Chassis" };
const rebuilt = { ...plate, partId: "rebuilt", syncedPartId: plate.partId };

it("names a restored plate rebuilt without its cut even when no edits produced origins", () => {
  expect(uncertainSources([plate], { made: [rebuilt], doubtful: [fixed, rebuilt] })).toEqual([
    "Plate",
  ]);
});

it("names a withheld source even when the remaining bodies were copied or deleted", () => {
  const copy = { partId: "copy", name: "Bracket" };
  const bracket = { partId: "restored:2", name: "Bracket", copyId: "copy:2" };
  expect(
    uncertainSources([plate, bracket, { partId: "deleted", name: "Lug", copyId: "copy:3" }], {
      made: [copy],
      doubtful: [fixed, copy],
      origins: { copy: bracket.partId },
      omittedPartIds: [plate.partId, fixed.partId],
    }),
  ).toEqual(["Plate", "Bracket"]);
});

it("deduplicates repeated evidence, using a restored id if the source name is blank", () => {
  const part = { ...plate, name: " " };
  expect(
    uncertainSources([part], { made: [], doubtful: [part], omittedPartIds: [part.partId] }),
  ).toEqual([plate.partId]);
});
