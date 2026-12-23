import * as NodeZlib from "node:zlib";

/**
 * Onshape saves a picked face, edge, vertex or body as `qCompressed(1.0, "<text>", id)`: a query
 * describing how the entity was made, packed into a string. This reads the string back.
 *
 * The text is `%` and one value, or `&<hex length>$<base64 of the zlib-compressed text>` when that's
 * shorter. A value starts with a letter saying what it is; numbers are hexadecimal unless noted:
 *
 * - `S4$EDGE`: a string of 4 characters. An id's parts are joined, `S11.6$F2oWtMCUQM7bEzN_1wireOp`,
 *   one length per part. `-d` in place of a length repeats an earlier piece of text.
 * - `A2`, `M4`: an array of 2 values; a map of 4 entries, each a string key and a value.
 * - `B5$Query`: the next value, tagged with the type `Query`. `C0` repeats an earlier type name.
 * - `D-1`: a decimal number. `T`, `F`: a boolean.
 * - `R1a`: the same value as an earlier one.
 *
 * Repeats count from the start of the text: pieces of text (strings, type names, an id's parts and
 * then the whole id) in the order they're written, and values in the order they end. The value inside
 * a tag counts once, as tagged; booleans don't count. Worked out from 534 saved picks, not documented by Onshape.
 */
export type SavedValue =
  | string
  | number
  | boolean
  /** An id's parts, joined in the text. */
  | { readonly kind: "parts"; readonly parts: readonly string[] }
  | { readonly kind: "array"; readonly items: readonly SavedValue[] }
  | { readonly kind: "map"; readonly entries: ReadonlyMap<string, SavedValue> }
  | { readonly kind: "tagged"; readonly tag: string; readonly value: SavedValue };

/** Thrown when a saved pick isn't written the way this reader knows; the pick can't be trusted. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown and caught inside the synchronous builtins.
export class SavedPickError extends Error {}

/** Picks are a few kilobytes; anything far larger isn't one. */
const LARGEST_PICK = 1 << 20;
/**
 * What a pick may hold once its repeats are written out, in values and characters, and how deep. The
 * recorded ones hold up to 5724, 22 deep; a few repeats of repeats could otherwise fill memory.
 */
const LARGEST_CONTENT = 1 << 16;
const DEEPEST = 100;

function unpacked(packed: string): string {
  if (packed.startsWith("%")) return packed.slice(1);
  const header = /^&([0-9a-f]+)\$/.exec(packed);
  if (!header) throw new SavedPickError(`it starts with ${JSON.stringify(packed.slice(0, 1))}`);
  let text: string;
  try {
    text = NodeZlib.inflateSync(Buffer.from(packed.slice(header[0].length), "base64"), {
      maxOutputLength: LARGEST_PICK,
    }).toString("utf8");
  } catch {
    throw new SavedPickError("its compressed text can't be read");
  }
  if (!text.startsWith("%")) throw new SavedPickError("its compressed text isn't a pick");
  if (text.length !== Number.parseInt(header[1]!, 16))
    throw new SavedPickError("its compressed text has the wrong length");
  return text.slice(1);
}

/** What two values share exactly when they're the same, so that one can be written as a repeat. */
function keyOf(value: SavedValue): string {
  if (typeof value !== "object") return JSON.stringify(value);
  switch (value.kind) {
    case "parts":
      return `S${JSON.stringify(value.parts)}`;
    case "array":
      return `[${value.items.map(keyOf).join()}]`;
    case "map":
      return `{${[...value.entries].map(([key, item]) => `${JSON.stringify(key)}:${keyOf(item)}`).join()}}`;
    case "tagged":
      return `${value.tag}(${keyOf(value.value)})`;
  }
}

/** Writes a value as Onshape does, repeats and all, without compressing it. */
export function writeSavedPick(pick: SavedValue): string {
  const hex = (n: number) => n.toString(16);
  const texts: string[] = [];
  const values: string[] = [];
  const string = (parts: readonly string[]) => {
    let text = "";
    const lengths = parts.map((part) => {
      const at = texts.indexOf(part);
      if (at >= 0) return `-${hex(at)}`;
      texts.push(part);
      text += part;
      return hex(part.length);
    });
    if (parts.length > 1) texts.push(parts.join("."));
    return `S${lengths.join(".")}$${text}`;
  };
  const tag = (name: string) => {
    const at = texts.indexOf(name);
    if (at >= 0) return `C${hex(at)}`;
    texts.push(name);
    return `B${hex(name.length)}$${name}`;
  };
  const inFull = (value: Exclude<SavedValue, boolean>): string => {
    if (typeof value === "string") return string([value]);
    if (typeof value === "number") return `D${value}`;
    switch (value.kind) {
      case "parts":
        return string(value.parts);
      case "array":
        return `A${hex(value.items.length)}${value.items.map((item) => write(item)).join("")}`;
      case "map":
        return `M${hex(value.entries.size)}${[...value.entries]
          .map(([key, item]) => write(key) + write(item))
          .join("")}`;
      case "tagged":
        return tag(value.tag) + write(value.value, false);
    }
  };
  const write = (value: SavedValue, counts = true): string => {
    if (typeof value === "boolean") return value ? "T" : "F";
    const key = keyOf(value);
    const earlier = counts ? values.indexOf(key) : -1;
    if (earlier >= 0) return `R${hex(earlier)}`;
    const text = inFull(value);
    if (counts) values.push(key);
    return text;
  };
  return `%${write(pick)}`;
}

export function readSavedPick(packed: string): SavedValue {
  const source = unpacked(packed);
  let at = 0;
  const texts: string[] = [];
  /** Each value written so far, with its size (see `size`). */
  const values: { readonly value: SavedValue; readonly size: number }[] = [];
  /** The values and characters read so far, repeats in full. */
  let size = 0;
  let depth = 0;
  /** The text read up to `copied`, with its numbers the way `writeSavedPick` puts them. */
  let asWritten = "%";
  let copied = 0;
  const fail = (what: string): never => {
    throw new SavedPickError(`${what} at character ${at}`);
  };
  const match = (pattern: RegExp, what: string): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(source);
    if (!found) return fail(`expected ${what}`);
    at = pattern.lastIndex;
    return found[0];
  };
  const hex = () => Number.parseInt(match(/[0-9a-f]+/y, "a number"), 16);
  const grow = (by: number) => {
    size += by;
    if (size > LARGEST_CONTENT) fail("more than a pick holds");
  };
  const earlier = <T>(list: readonly T[], index: number): T =>
    index < list.length ? list[index]! : fail("a repeat of something not written yet");
  const take = (length: number) => {
    if (at + length > source.length) return fail("text cut short");
    const text = source.slice(at, (at += length));
    texts.push(text);
    return text;
  };

  /** The `<length>.<length>$<text>` after an `S`: one part per length. */
  const parts = (): string[] => {
    const lengths = [match(/-?[0-9a-f]+/y, "a length")];
    while (source[at] === ".") {
      at++;
      lengths.push(match(/-?[0-9a-f]+/y, "a length"));
    }
    match(/\$/y, "$");
    const read = lengths.map((length) =>
      length.startsWith("-")
        ? earlier(texts, Number.parseInt(length.slice(1), 16))
        : take(Number.parseInt(length, 16)),
    );
    grow(read.reduce((sum, part) => sum + part.length, 0));
    if (read.length > 1) texts.push(read.join("."));
    return read;
  };
  const string = (): SavedValue => {
    const [first, ...rest] = parts();
    return rest.length ? { kind: "parts", parts: [first!, ...rest] } : first!;
  };

  const value = (counts = true): SavedValue => {
    const kind = source[at++];
    if (kind === "R") {
      const repeated = earlier(values, hex());
      grow(repeated.size);
      return repeated.value;
    }
    const before = size;
    grow(1);
    if (++depth > DEEPEST) fail("values nested too deep");
    const read = ((): SavedValue => {
      switch (kind) {
        case "S":
          return string();
        case "D": {
          const written = match(/-?\d+(?:\.\d+)?(?:E-?\d+)?/y, "a number");
          asWritten += source.slice(copied, at - written.length) + String(Number(written));
          copied = at;
          return Number(written);
        }
        case "T":
          return true;
        case "F":
          return false;
        case "A": {
          const items: SavedValue[] = [];
          for (let left = hex(); left > 0; left--) items.push(value());
          return { kind: "array", items };
        }
        case "M": {
          const entries = new Map<string, SavedValue>();
          for (let left = hex(); left > 0; left--) {
            const key = value();
            if (typeof key !== "string") return fail("a map key that isn't text");
            entries.set(key, value());
          }
          return { kind: "map", entries };
        }
        case "B": {
          const length = hex();
          match(/\$/y, "$");
          return { kind: "tagged", tag: take(length), value: value(false) };
        }
        case "C":
          return { kind: "tagged", tag: earlier(texts, hex()), value: value(false) };
        default:
          at--;
          return fail(`an unknown value ${JSON.stringify(kind)}`);
      }
    })();
    depth--;
    if (counts && typeof read !== "boolean") values.push({ value: read, size: size - before });
    return read;
  };

  const pick = value();
  if (at !== source.length) fail("more text than one value");
  // Written back, a pick that was understood comes out exactly as it was saved.
  if (writeSavedPick(pick) !== asWritten + source.slice(copied))
    fail("text Onshape would write another way");
  return pick;
}
