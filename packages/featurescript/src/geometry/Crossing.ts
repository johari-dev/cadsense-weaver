import type { Vec2 } from "./Sketch.ts";

/** A polynomial piece of a curve by its Bézier control points. It lies within their box. */
export type BezierSpan = readonly Vec2[];

/** Pieces nearer than this, in meters, count as touching. */
const TOUCH = 1e-9;
/** Points nearer than this are one, given with a rounding error. */
const ROUNDING = 1e-12;
/** Looks at one pair of pieces, and at all, before those that run along each other count as touching. */
const PATIENCE = 20_000;
const PATIENCE_IN_ALL = 2_000_000;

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
const areBoxesApart = (a: Box, b: Box) =>
  a.low[0] > b.high[0] + TOUCH ||
  b.low[0] > a.high[0] + TOUCH ||
  a.low[1] > b.high[1] + TOUCH ||
  b.low[1] > a.high[1] + TOUCH;
/** Whether a line along `a`'s chord, or beside it, has all of `a` on one side and all of `b` on the other. */
function isChordBetween(a: BezierSpan, b: BezierSpan): boolean {
  const [[ax, ay], [bx, by]] = [a[0]!, a.at(-1)!];
  const length = Math.hypot(bx - ax, by - ay);
  if (length === 0) return false;
  const across = (span: BezierSpan) =>
    span.map(([x, y]) => ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / length);
  const [own, other] = [across(a), across(b)];
  return (
    Math.min(...own) > Math.max(...other) + TOUCH || Math.min(...other) > Math.max(...own) + TOUCH
  );
}

/**
 * Whether spans that follow each other keep going one way: every leg of their control polygons is
 * within less than half a turn of the others, so has a part along one direction, and so has the curve
 * everywhere. Then it can't come back to itself.
 */
function keepsOn(...spans: readonly BezierSpan[]): boolean {
  let first: Vec2 | undefined;
  let [least, most] = [0, 0];
  for (const span of spans)
    for (let i = 1; i < span.length; i++) {
      const [x, y] = [span[i]![0] - span[i - 1]![0], span[i]![1] - span[i - 1]![1]];
      if (x === 0 && y === 0) continue;
      first ??= [x, y];
      const turn = Math.atan2(first[0] * y - first[1] * x, first[0] * x + first[1] * y);
      [least, most] = [Math.min(least, turn), Math.max(most, turn)];
    }
  return most - least < Math.PI - 1e-9;
}

/**
 * Whether a curve crosses or touches itself, given its spans in order. That it ends where it starts
 * doesn't count. Not by sampling: spans are halved until each keeps going one way, and two of them
 * until something comes between them, so what isn't found apart isn't.
 */
export function crossesItself(spans: readonly BezierSpan[]): boolean {
  const parts: BezierSpan[] = [];
  /** Whether it turns right back within less than `TOUCH`. */
  let hasCusp = false;
  const straighten = (span: BezierSpan) => {
    const size = sizeOf(boxOf(span));
    // Such as what a trim leaves before a knot it's meant to be at.
    if (size <= ROUNDING) return;
    if (keepsOn(span)) parts.push(span);
    else if (size <= TOUCH) hasCusp = true;
    else split(span).forEach(straighten);
  };
  spans.forEach(straighten);
  if (hasCusp) return true;
  const isOne = (p: Vec2 | undefined, q: Vec2 | undefined) =>
    p !== undefined && q !== undefined && Math.hypot(p[0] - q[0], p[1] - q[1]) <= ROUNDING;
  const isLoop = isOne(parts[0]?.[0], parts.at(-1)?.at(-1));
  // Pieces that follow each other share their point to the last digit, which `keepsOn` goes by.
  const pieces = parts.map((part, i) => {
    const before = i > 0 ? parts[i - 1]! : isLoop ? parts.at(-1)! : null;
    const span = before ? [before.at(-1)!, ...part.slice(1)] : part;
    return { span, box: boxOf(span) };
  });

  let [looked, inAll] = [0, 0];
  /** `ab`: b starts where a ends. `ba`: a starts where b ends. */
  const meet = (a: BezierSpan, b: BezierSpan, ab: boolean, ba: boolean): boolean => {
    const [p, q] = [boxOf(a), boxOf(b)];
    if (areBoxesApart(p, q) || isChordBetween(a, b) || isChordBetween(b, a)) return false;
    if (ab !== ba && keepsOn(...(ab ? [a, b] : [b, a]))) return false;
    if (++looked > PATIENCE || ++inAll > PATIENCE_IN_ALL) return true;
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
      looked = 0;
      const wraps = isLoop && a.index === 0 && b.index === pieces.length - 1;
      if (meet(a.span, b.span, b.index === a.index + 1, wraps)) return true;
    }
    open.push(piece);
  }
  return false;
}
