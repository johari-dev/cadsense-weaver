import { assert, it } from "@effect/vitest";

import { subagentThreadTitle } from "@t3tools/provider-core/server/subagentProjection";

it("truncates long subagent titles at a grapheme boundary", () => {
  const title = subagentThreadTitle({
    parentTitle: "Parent",
    prompt: `${"a".repeat(67)}\u{1F1FA}\u{1F1F8} and more prompt text`,
    ordinal: 1,
  });
  assert.strictEqual(title, `${"a".repeat(67)}...`);
});
