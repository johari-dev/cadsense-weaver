import type { Vec2 } from "./Sketch.ts";

/** A polynomial piece of a curve by its Bézier control points. It lies within their box. */
export type BezierSpan = readonly Vec2[];

/** Pieces nearer than this, in meters, count as touching. */
const TOUCH = 1e-9;
/** Pairs looked at before two stretches that run along each other are taken to touch. */
const PATIENCE = 200_000;

const split = (span: BezierSpan): readonly [BezierSpan, BezierSpan] => {
  const [left, right]: [Vec2[], Vec2[]] = [[span[0]!], [span.at(-1)!]];
  let row = span;
  while (row.length > 1) {
    row = row.slice(1).map(([x, y], i): Vec2 => [(row[i]![0] + x) / 2, (row[i]![1] + y) / 2]);
    left.push(row[0]!);
    right.unshift(row.at(-1)!);
  }
  return [left, right];
};
interface Box {
  readonly low: Vec2;
  readonly high: Vec2;
}
const boxOf = (span: BezierSpan): Box => {
  const [xs, ys] = [span.map(([x]) => x), span.map(([, y]) => y)];
  return {
    low: [Math.min(...xs), Math.min(...ys)],
    high: [Math.max(...xs), Math.max(...ys)],
  };
};
const sizeOf = ({ low, high }: Box) => Math.max(high[0] - low[0], high[1] - low[1]);
const apart = (a: Box, b: Box) =>
  a.low[0] > b.high[0] + TOUCH ||
  b.low[0] > a.high[0] + TOUCH ||
  a.low[1] > b.high[1] + TOUCH ||
  b.low[1] > a.high[1] + TOUCH;

/**
 * Whether spans that follow each other keep going one way: every leg of their control polygons has a
 * part along one direction, and so has the curve everywhere. Then it can't come back to itself.
 */
function keepsOn(...spans: readonly BezierSpan[]): boolean {
  const legs = spans.flatMap((span) =>
    span.slice(1).flatMap(([x, y], i): Vec2[] => {
      const leg: Vec2 = [x - span[i]![0], y - span[i]![1]];
      const length = Math.hypot(...leg);
      return length > 0 ? [[leg[0] / length, leg[1] / length]] : [];
    }),
  );
  const way = legs.reduce<Vec2>(([x, y], [u, v]) => [x + u, y + v], [0, 0]);
  return legs.every(([u, v]) => u * way[0] + v * way[1] > 1e-12);
}

/**
 * Whether a curve crosses or touches itself, given its spans in order. That its last point may be its
 * first (`closed`) doesn't count. Not by sampling: spans are halved until each keeps going one way,
 * and two of them until their boxes come apart, so what isn't found apart isn't.
 */
export function crossesItself(spans: readonly BezierSpan[], closed: boolean): boolean {
  const pieces: { readonly span: BezierSpan; readonly box: Box }[] = [];
  const straighten = (span: BezierSpan) => {
    const box = boxOf(span);
    // At a cusp no piece keeps going one way, however small. What's this small is left out.
    if (sizeOf(box) <= TOUCH) return;
    if (keepsOn(span)) pieces.push({ span, box });
    else split(span).forEach(straighten);
  };
  spans.forEach(straighten);

  let looked = 0;
  /** `ab`: b starts where a ends. `ba`: a starts where b ends. */
  const meet = (a: BezierSpan, b: BezierSpan, ab: boolean, ba: boolean): boolean => {
    const [p, q] = [boxOf(a), boxOf(b)];
    if (apart(p, q)) return false;
    if (ab !== ba && keepsOn(...(ab ? [a, b] : [b, a]))) return false;
    if (++looked > PATIENCE) return true;
    if (Math.max(sizeOf(p), sizeOf(q)) <= TOUCH) return !ab && !ba;
    if (sizeOf(p) >= sizeOf(q)) {
      const [first, last] = split(a);
      return meet(first, b, false, ba) || meet(last, b, ab, false);
    }
    const [first, last] = split(b);
    return meet(a, first, ab, false) || meet(a, last, false, ba);
  };

  // Along the curve's longer side, each piece against those that still reach it.
  const whole = boxOf(pieces.flatMap(({ span }) => span));
  const axis = whole.high[0] - whole.low[0] >= whole.high[1] - whole.low[1] ? 0 : 1;
  const inOrder = pieces.map((piece, index) => ({ ...piece, index }));
  inOrder.sort((p, q) => p.box.low[axis] - q.box.low[axis]);
  let open: typeof inOrder = [];
  for (const piece of inOrder) {
    open = open.filter((other) => other.box.high[axis] + TOUCH >= piece.box.low[axis]);
    for (const other of open) {
      const [a, b] = other.index < piece.index ? [other, piece] : [piece, other];
      const wraps = closed && a.index === 0 && b.index === pieces.length - 1;
      if (meet(a.span, b.span, b.index === a.index + 1, wraps)) return true;
    }
    open.push(piece);
  }
  return false;
}
