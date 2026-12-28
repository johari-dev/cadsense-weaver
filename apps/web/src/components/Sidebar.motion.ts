const motionTiming = { duration: 150, easing: "ease-out" };
const rowTravel = (height: number) => Math.min(height, 40);
// Fades clone removed rows and animate clones and entries; intervening layout reads force reflows.
const MAX_FADED_ROWS_PER_UPDATE = 40;
// Animating an offscreen row defeats its content-visibility: auto.
const VIEWPORT_ANIMATION_OVERSCAN_PX = 100;

type RowPosition = {
  top: number;
  left: number;
  width: number;
  height: number;
};

function progress(animation: Animation) {
  return animation.playState === "finished"
    ? 1
    : (animation.effect?.getComputedTiming().progress ?? 0);
}

/** Position the list so all direct children's offsetTop share an origin. */
export function createSidebarListMotion(parent: HTMLUListElement) {
  let positions: Map<HTMLElement, RowPosition> | null = null;
  let disposed = false;
  const reducedMotion = parent.ownerDocument.defaultView?.matchMedia(
    "(prefers-reduced-motion: reduce)",
  );
  const running = new Map<HTMLElement, { animation: Animation; offset: number }>();
  const entering = new Map<HTMLElement, { animation: Animation; travel: number }>();
  const exiting = new Map<HTMLElement, Animation>();
  const scroller = parent.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  let scrollTop = scroller?.scrollTop ?? 0;
  const trackScroll = () => {
    scrollTop = scroller?.scrollTop ?? 0;
  };
  scroller?.addEventListener("scroll", trackScroll, { passive: true });

  const remainingOffset = (node: HTMLElement) => {
    const current = running.get(node);
    const run = current ? current.offset * (1 - progress(current.animation)) : 0;
    const entry = entering.get(node);
    const enter = entry ? entry.travel * (1 - progress(entry.animation)) : 0;
    return run + enter;
  };
  const clearFades = () => {
    for (const entry of entering.values()) entry.animation.cancel();
    for (const animation of exiting.values()) animation.cancel();
    for (const node of exiting.keys()) node.remove();
    entering.clear();
    exiting.clear();
  };
  /** Clones a removed row where it was and animates it away between its neighbors. */
  const fadeOut = (
    node: HTMLElement,
    position: RowPosition,
    startTop: number,
    travel: number,
    foldedHeight?: number,
  ) => {
    if (position.height === 0) return;
    const clone = node.cloneNode(true) as HTMLElement;
    for (const element of [clone, ...clone.querySelectorAll("*")]) {
      for (const attribute of Array.from(element.attributes)) {
        if (
          (attribute.name === "id" && element.namespaceURI !== "http://www.w3.org/2000/svg") ||
          attribute.name === "data-thread-item" ||
          attribute.name === "data-thread-selection-safe" ||
          attribute.name === "data-testid"
        ) {
          element.removeAttribute(attribute.name);
        }
      }
    }
    clone.setAttribute("aria-hidden", "true");
    clone.inert = true;
    Object.assign(clone.style, {
      position: "absolute",
      top: `${startTop}px`,
      left: `${position.left}px`,
      width: `${position.width}px`,
      height: `${position.height}px`,
      margin: "0",
      boxSizing: "border-box",
      contentVisibility: "visible",
      transform: "none",
      transformOrigin: "top",
      transition: "none",
      pointerEvents: "none",
    });
    parent.append(clone);
    const entry = entering.get(node);
    const entryProgress = entry ? progress(entry.animation) : 1;
    const animation = clone.animate(
      foldedHeight !== undefined
        ? [
            { opacity: entryProgress, transform: "translateY(0px) scaleY(1)" },
            {
              opacity: 0,
              transform: `translateY(${travel}px) scaleY(${foldedHeight / position.height})`,
            },
          ]
        : [
            { opacity: entryProgress, transform: "translateY(0px)" },
            { opacity: 0, transform: `translateY(${travel}px)` },
          ],
      motionTiming,
    );
    exiting.set(clone, animation);
    animation.addEventListener(
      "finish",
      () => {
        clone.remove();
        exiting.delete(clone);
      },
      { once: true },
    );
  };

  const cancel = (node: HTMLElement) => {
    running.get(node)?.animation.cancel();
    running.delete(node);
  };
  const suspend = () => {
    for (const node of running.keys()) cancel(node);
    clearFades();
    positions = null;
  };
  const move = (node: HTMLElement, offset: number) => {
    cancel(node);
    const entry = entering.get(node);
    if (entry) entry.travel = 0;
    if (offset === 0 && !entry) return;
    const animation = node.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0px)" }],
      motionTiming,
    );
    running.set(node, { animation, offset });
    animation.addEventListener(
      "finish",
      () => {
        if (running.get(node)?.animation === animation) running.delete(node);
      },
      { once: true },
    );
  };

  return {
    update(animate: boolean) {
      if (disposed) return;
      // A hidden list (the closed narrow sheet stays mounted) reports zero
      // offsets, which would make the first pass after it opens animate every row.
      if (parent.getClientRects().length === 0) {
        suspend();
        return;
      }
      const next = new Map(
        Array.from(parent.children)
          .filter((node): node is HTMLElement => node instanceof HTMLElement && !exiting.has(node))
          .map((node) => [
            node,
            {
              top: node.offsetTop,
              left: node.offsetLeft,
              width: node.offsetWidth,
              height: node.offsetHeight,
            },
          ]),
      );
      let fadeCount = 0;
      if (positions !== null) {
        for (const [node, position] of positions) {
          if (!next.has(node) && position.height > 0) fadeCount++;
        }
        for (const [node, position] of next) {
          if (!positions.has(node) && position.height > 0) fadeCount++;
        }
      }
      const kept = (node: HTMLElement) => next.has(node);
      const shouldAnimate =
        animate &&
        positions !== null &&
        !reducedMotion?.matches &&
        fadeCount <= MAX_FADED_ROWS_PER_UPDATE;
      // A removal near the bottom shrinks the list and the browser clamps scrollTop, moving
      // every row on screen; offsets include that shift so those rows slide instead of jump.
      let shift = 0;
      if (scroller !== null) {
        const max = scroller.scrollHeight - scroller.clientHeight;
        if (scrollTop > max && scroller.scrollTop >= max - 1)
          shift = scroller.scrollTop - scrollTop;
      }
      const visibleTop =
        scroller === null
          ? -Infinity
          : scroller.getBoundingClientRect().top - parent.getBoundingClientRect().top;
      const visibleBottom = scroller === null ? Infinity : visibleTop + scroller.clientHeight;
      // Check both edges along the whole path, including folds that change the row's height.
      const passesViewport = (top: number, offset: number, height: number, endHeight = height) =>
        top + Math.max(height, offset + endHeight) >= visibleTop - VIEWPORT_ANIMATION_OVERSCAN_PX &&
        top + Math.min(offset, 0) <= visibleBottom + VIEWPORT_ANIMATION_OVERSCAN_PX;
      const movedDelta = new Map<HTMLElement, number>();
      const nextOrder = [...next.keys()];
      const oldOrder = positions === null ? [] : [...positions.keys()];
      const ridingDelta = (
        order: readonly HTMLElement[],
        index: number,
        retained: (node: HTMLElement) => boolean,
      ) => {
        for (let cursor = index - 1; cursor >= 0; cursor--) {
          const node = order[cursor]!;
          const delta = movedDelta.get(node);
          if (delta !== undefined) return delta;
          if (retained(node)) return remainingOffset(node);
        }
        return undefined;
      };
      /** The travel of the first kept row after `index`, as `ridingDelta` measures the one before. */
      const followingDelta = (order: readonly HTMLElement[], index: number) => {
        for (let cursor = index + 1; cursor < order.length; cursor++) {
          const node = order[cursor]!;
          const delta = movedDelta.get(node);
          if (delta !== undefined) return delta;
          if (kept(node)) return remainingOffset(node);
        }
        return undefined;
      };
      if (!shouldAnimate) clearFades();
      else {
        for (const [node, position] of next) {
          const previousTop = positions!.get(node)?.top;
          if (previousTop === undefined || previousTop + shift === position.top) continue;
          movedDelta.set(node, previousTop + remainingOffset(node) - position.top + shift);
        }
        for (const [node, position] of positions!) {
          if (kept(node)) continue;
          const index = oldOrder.indexOf(node);
          const delta = ridingDelta(oldOrder, index, kept);
          // A row with rows on both sides, such as one just settled or the open thread of a
          // collapsed shelf, closes between them; fading in place or riding with the row above
          // painted it over the rows rising from below.
          const below = followingDelta(oldOrder, index);
          const travel = delta === undefined ? rowTravel(position.height) : -delta;
          const startTop = position.top + remainingOffset(node) + shift;
          // The top travels with the row above and the bottom with the row below.
          const foldedHeight =
            delta !== undefined && below !== undefined
              ? Math.max(0, position.height + delta - below)
              : undefined;
          if (passesViewport(startTop, travel, position.height, foldedHeight)) {
            fadeOut(node, position, startTop, travel, foldedHeight);
          }
        }
      }
      for (const [node, entry] of entering) {
        if (!next.has(node)) {
          entry.animation.cancel();
          entering.delete(node);
        }
      }
      for (const node of running.keys()) {
        if (!shouldAnimate || !next.has(node)) cancel(node);
      }
      if (shouldAnimate) {
        for (const [index, node] of nextOrder.entries()) {
          const position = next.get(node)!;
          const previousTop = positions!.get(node)?.top;
          if (previousTop === undefined) {
            if (position.height > 0) {
              const delta = ridingDelta(nextOrder, index, (n) => positions!.has(n));
              const travel = delta === undefined ? -rowTravel(position.height) : delta;
              if (!passesViewport(position.top, travel, position.height)) continue;
              const animation = node.animate(
                [
                  { opacity: 0, transform: `translateY(${travel}px)` },
                  { opacity: 1, transform: "translateY(0px)" },
                ],
                motionTiming,
              );
              entering.set(node, { animation, travel });
              animation.addEventListener(
                "finish",
                () => {
                  if (entering.get(node)?.animation === animation) entering.delete(node);
                },
                { once: true },
              );
            }
            continue;
          }
          const delta = movedDelta.get(node);
          if (delta === undefined) continue;
          if (passesViewport(position.top, delta, position.height)) {
            move(node, delta);
          } else {
            cancel(node);
            // Without a new move to override it, the old entry transform would still apply.
            entering.get(node)?.animation.cancel();
            entering.delete(node);
          }
        }
      }
      positions = next;
      if (scroller !== null) scrollTop = scroller.scrollTop;
    },
    dispose() {
      suspend();
      scroller?.removeEventListener("scroll", trackScroll);
      disposed = true;
    },
  };
}
