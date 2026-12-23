import { describe, expect, it } from "vite-plus/test";

import { moveThreadDetailsBlock, resolveThreadDetailsOrder } from "./threadDetailsItems";

describe("thread details items", () => {
  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["context", "retired", "relationships", "context"],
      }),
    ).toEqual(["context", "machineLoad", "relationships", "tasks"]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    const moved = moveThreadDetailsBlock(order, "context", "relationships");
    expect(moved[0]).toBe("context");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "context",
        "machineLoad",
      ),
    ).not.toEqual([]);
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "context",
        "tasks",
      ),
    ).toEqual([]);
  });
});
