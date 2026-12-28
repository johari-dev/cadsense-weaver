import { describe, expect, it } from "vite-plus/test";
import { createSidebarListMotion } from "./Sidebar.motion";

function createRow() {
  const row = document.createElement("li");
  row.style.height = "50px";
  return row;
}

function setup(scrollTop: number) {
  const viewport = document.createElement("div");
  viewport.dataset.slot = "scroll-area-viewport";
  viewport.style.cssText = "height: 300px; overflow: auto; overflow-anchor: none";
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0";
  const rows = Array.from({ length: 200 }, createRow);
  list.append(...rows);
  viewport.append(list);
  document.body.append(viewport);
  viewport.scrollTop = scrollTop;
  const motion = createSidebarListMotion(list);
  motion.update(false);
  return {
    viewport,
    list,
    rows,
    motion,
    [Symbol.dispose]() {
      motion.dispose();
      viewport.remove();
    },
  };
}

describe("sidebar list motion", () => {
  it("skips offscreen shifts while animating visible and crossing rows", () => {
    using fixture = setup(5000);
    const { list, rows, motion } = fixture;
    const crossing = rows.at(-1)!;
    list.prepend(crossing);
    motion.update(true);

    expect(rows[1]!.getAnimations()).toHaveLength(0);
    expect(rows[102]!.getAnimations()).toHaveLength(1);
    expect(crossing.getAnimations()).toHaveLength(1);
    expect(list.getAnimations({ subtree: true }).length).toBeLessThan(20);
  });

  it("keeps a folding removal when only its lower edge reaches the viewport", () => {
    using fixture = setup(500);
    const { list, rows, motion, viewport } = fixture;
    // The top stays at 200 while the row below moves from 250 to 750.
    rows[4]!.replaceWith(...Array.from({ length: 11 }, createRow));
    rows[100]!.remove();
    motion.update(true);

    const clones = list.querySelectorAll('[aria-hidden="true"]');
    expect(clones).toHaveLength(1);
    const clone = clones[0]!;
    const fold = clone.getAnimations()[0]!;
    fold.pause();
    fold.currentTime = 100;
    expect(clone.getBoundingClientRect().top).toBeLessThan(viewport.getBoundingClientRect().top);
    expect(clone.getBoundingClientRect().bottom).toBeGreaterThan(
      viewport.getBoundingClientRect().top,
    );
  });

  it("cancels an interrupted entry when its next move stays below the viewport", () => {
    using fixture = setup(500);
    const { list, rows, motion } = fixture;
    const row = createRow();
    rows[5]!.before(...Array.from({ length: 14 }, createRow));
    rows[11]!.after(row);
    motion.update(true);

    // The entry rides the previous row from 600 to 1300. Interrupt it just beyond overscan.
    const entry = row.getAnimations()[0]!;
    entry.pause();
    entry.currentTime = 50;
    const top = () => row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    expect(top()).toBeGreaterThan(900);
    expect(top()).toBeLessThan(1000);

    rows[6]!.before(row);
    motion.update(true);

    expect(row.getAnimations()).toHaveLength(0);
    expect(top()).toBe(1000);
  });
});
