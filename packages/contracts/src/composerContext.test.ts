import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  CadContextRecord,
  COMPOSER_CONTEXT_KINDS,
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "./composerContext.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const base = { version: 1, contextId: "ctx_1" } as const;

const knownRecords: Record<(typeof COMPOSER_CONTEXT_KINDS)[number], Record<string, unknown>> = {
  image: {
    ...base,
    kind: "image",
    label: "checkout-error.png",
    attachmentId: "att_1",
    name: "checkout-error.png",
    mimeType: "image/png",
    sizeBytes: 1234,
  },
  file: {
    ...base,
    kind: "file",
    label: "notes.txt",
    attachmentId: "att_2",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  },
  mention: { ...base, kind: "mention", label: "@src/index.ts", path: "src/index.ts" },
  skill: { ...base, kind: "skill", label: "$pinchtab", name: "pinchtab" },
  thread: {
    ...base,
    kind: "thread",
    label: "Fix login flow",
    environmentId: "environment-1",
    threadId: "thread-1",
    title: "Fix login flow",
  },
  response: {
    ...base,
    kind: "response",
    label: "Reviewer (search) finished",
    citation: {
      version: 1,
      environmentId: "environment-1",
      threadId: "thread-1",
      messageId: "message-1",
      text: "Reviewer (search) finished and returned blocked on one finding.",
      start: 0,
      end: 63,
      prefix: "",
      suffix: " I read its report",
    },
    itemId: "turn-item-1",
    subagents: [
      { threadId: "thread-2", title: "review pr 412 (search)" },
      { threadId: "thread-3", title: "review pr 413", environmentId: "environment-2" },
    ],
  },
  cad: {
    ...base,
    kind: "cad",
    label: "Bore and 2 more",
    source: {
      documentId: "0123456789abcdef01234567",
      workspaceId: "0123456789abcdef01234567",
      elementId: "0123456789abcdef01234567",
      microversionId: "0123456789abcdef01234567",
    },
    features: [{ featureId: "FXEi5JvwYdi27Gf_1", name: "Bore" }],
    faceIds: ["JUC"],
    edgeIds: ["KWFB"],
    leftOut: 0,
  },
};

describe("ComposerContextRecord", () => {
  it("keeps unknown kinds with their payload", () => {
    const decoded = decodeRecord({
      ...base,
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
    expect(Option.getOrThrow(decoded)).toEqual({
      version: 1,
      contextId: "ctx_1",
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
  });
});

describe("OrchestrationMessageContext", () => {
  it("drops undecodable records and keeps valid siblings", () => {
    const context = decodeContext({
      version: 1,
      records: [
        knownRecords.skill,
        { version: 1, kind: "image" },
        { ...knownRecords.mention, contextId: "ctx_2" },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual(["skill", "mention"]);
  });
});

describe("CadContextRecord", () => {
  const spot = {
    partId: "JHD",
    faceId: "JUC",
    isSeeThrough: false,
    middle: [12.5, 0, 6],
    isMiddleOnIt: true,
    min: [2.5, -10, 6],
    max: [22.5, 10, 6],
    onRobot: [{ pieceId: "arm p2", middle: [112.5, 0, 306] }],
    moreOnRobot: 2,
  };

  it("keeps where an area was circled, and reads a message from before that", () => {
    const decodeCad = Schema.decodeUnknownSync(CadContextRecord);
    expect(decodeCad({ ...knownRecords.cad, spots: [spot] }).spots).toEqual([spot]);
    const partly = { ...spot, min: [2.5, null, 6], max: [22.5, null, 6] };
    expect(decodeCad({ ...knownRecords.cad, spots: [partly] }).spots).toEqual([partly]);
    const local = {
      ...spot,
      partId: null,
      faceId: null,
      madeBy: [{ featureId: "F1", name: "Boss" }],
    };
    expect(decodeCad({ ...knownRecords.cad, spots: [local] }).spots).toEqual([local]);
    expect(decodeCad(knownRecords.cad)).not.toHaveProperty("spots");
  });
});
