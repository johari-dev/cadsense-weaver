import { ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useThreadSelectionStore } from "./threadSelectionStore";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_C = ThreadId.make("thread-c");
const THREAD_D = ThreadId.make("thread-d");
const THREAD_E = ThreadId.make("thread-e");

const ORDERED = [THREAD_A, THREAD_B, THREAD_C, THREAD_D, THREAD_E] as const;

describe("threadSelectionStore", () => {
  beforeEach(() => {
    useThreadSelectionStore.getState().clearSelection();
  });

  describe("starting from the open thread", () => {
    it("Cmd-click and Shift-click select the same threads", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_C, THREAD_B);
      store.toggleThread(THREAD_D, THREAD_B);
      const toggled = [...useThreadSelectionStore.getState().selectedThreadKeys].toSorted();

      store.clearSelection();
      store.rangeSelectTo(THREAD_D, ORDERED, THREAD_B);
      const ranged = [...useThreadSelectionStore.getState().selectedThreadKeys].toSorted();

      expect(toggled).toEqual([THREAD_B, THREAD_C, THREAD_D]);
      expect(ranged).toEqual(toggled);
    });
  });

  describe("rangeSelectTo", () => {
    it.each([
      ["narrows", THREAD_C, [THREAD_B, THREAD_C]],
      ["reverses", THREAD_A, [THREAD_A, THREAD_B]],
    ] as const)("%s the range from the open thread", (_, target, expected) => {
      const store = useThreadSelectionStore.getState();
      store.rangeSelectTo(THREAD_E, ORDERED, THREAD_B);
      store.rangeSelectTo(target, ORDERED, THREAD_B);

      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(new Set(expected));
    });

    it("keeps Cmd/Ctrl picks that the previous range covered", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_D);
      store.toggleThread(THREAD_B);
      store.rangeSelectTo(THREAD_E, ORDERED);
      store.rangeSelectTo(THREAD_C, ORDERED);

      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
        new Set([THREAD_B, THREAD_C, THREAD_D]),
      );
    });

    it("keeps the previous range when Cmd/Ctrl starts a new anchor", () => {
      const store = useThreadSelectionStore.getState();
      store.rangeSelectTo(THREAD_B, ORDERED, THREAD_A);
      store.toggleThread(THREAD_E, THREAD_A);
      store.rangeSelectTo(THREAD_D, ORDERED, THREAD_A);

      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
        new Set([THREAD_A, THREAD_B, THREAD_D, THREAD_E]),
      );
    });

    it.each([
      ["anchor", THREAD_B],
      ["target", THREAD_E],
    ] as const)("keeps the previous range when the %s leaves the list", (_, hidden) => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_B);
      store.rangeSelectTo(THREAD_D, ORDERED);
      store.rangeSelectTo(
        THREAD_E,
        ORDERED.filter((key) => key !== hidden),
      );

      const state = useThreadSelectionStore.getState();
      expect(state.anchorThreadKey).toBe(THREAD_E);
      expect(state.selectedThreadKeys).toEqual(new Set([THREAD_B, THREAD_C, THREAD_D, THREAD_E]));
      store.rangeSelectTo(THREAD_E, ORDERED);
      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
        state.selectedThreadKeys,
      );
    });

    it("can still narrow the range after a non-anchor thread is removed", () => {
      const store = useThreadSelectionStore.getState();
      store.rangeSelectTo(THREAD_E, ORDERED, THREAD_B);
      store.removeFromSelection([THREAD_D]);
      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_B);

      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
        new Set([THREAD_B, THREAD_C]),
      );
    });

    it("keeps the remaining threads when the anchor is removed", () => {
      const store = useThreadSelectionStore.getState();
      store.rangeSelectTo(THREAD_D, ORDERED, THREAD_B);
      store.removeFromSelection([THREAD_B]);
      store.rangeSelectTo(THREAD_A, ORDERED, THREAD_B);

      expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
        new Set([THREAD_A, THREAD_C, THREAD_D]),
      );
    });

    it("preserves previously selected threads outside the range", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.toggleThread(THREAD_B);

      store.rangeSelectTo(THREAD_D, ORDERED);

      const state = useThreadSelectionStore.getState();
      expect(state.selectedThreadKeys.has(THREAD_A)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_B)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_C)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_D)).toBe(true);
      expect(state.selectedThreadKeys.size).toBe(4);
    });

    it("does not reselect a thread that Cmd-click deselected", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_E, THREAD_A);
      store.toggleThread(THREAD_E, THREAD_A);

      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_A);

      expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual([
        THREAD_A,
        THREAD_C,
      ]);
    });
  });
});
