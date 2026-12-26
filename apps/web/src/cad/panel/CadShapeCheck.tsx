import type { CadShapeCheck } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { useEffect } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { CadViewer } from "../viewer/cadViewerTypes";

type Differs = Extract<CadShapeCheck, { readonly _tag: "differs" }>;

/** The shape that Onshape built is not the one that the user saw here. Undefined for a send of an older version. */
export const differs = (shape: CadShapeCheck | undefined): shape is Differs =>
  shape?._tag === "differs";

const UNITS = { mm: { meters: 1e-3, digits: 1 }, in: { meters: 0.0254, digits: 2 } } as const;

/** Where the largest difference is and how large, in one sentence. */
export function useLargestPlace() {
  const gt = useGT();
  const locale = useFormattingLocale();
  return ({ places }: Differs, unit: keyof typeof UNITS): string | null => {
    const [place] = places;
    if (place === undefined) return null;
    const { meters, digits } = UNITS[unit];
    const format = new Intl.NumberFormat(locale, { maximumFractionDigits: digits });
    const { min, max, material } = place;
    const least = 10 ** -digits;
    const middle = min.map((low, axis) => format.format((low + max[axis]!) / 2 / meters));
    const at = `(${middle.join("; ")}) ${unit}`;
    const lengths = min.map((low, axis) => {
      const length = (max[axis]! - low) / meters;
      // Too thin to show is not nothing.
      return length > 0 && length < least / 2 ? `< ${format.format(least)}` : format.format(length);
    });
    const size = `${lengths.join(" × ")} ${unit}`;
    switch (material) {
      case "less":
        return gt`Onshape has less material around ${{ at }}, in an area of ${{ size }}.`;
      case "more":
        return gt`Onshape has more material around ${{ at }}, in an area of ${{ size }}.`;
      case "other":
        return gt`Onshape's surface is another one around ${{ at }}, in an area of ${{ size }}.`;
    }
  };
}

/** What a merge brings that the preview did not show. */
export function ShapeDifference(props: {
  readonly shape: Differs;
  readonly unit: keyof typeof UNITS;
  /** The model on screen has these places marked. */
  readonly isMarked: boolean;
}) {
  const gt = useGT();
  const largest = useLargestPlace()(props.shape, props.unit);
  const { placeCount: count, parts } = props.shape;
  return (
    <>
      <p>
        <span className="font-medium text-foreground">
          {gt`${plural(
            { count },
            {
              one: part`The part on the temporary branch differs from the preview in one place.`,
              other: part`The part on the temporary branch differs from the preview in ${{ count }} places.`,
            },
          )}`}
        </span>{" "}
        {count > 1 ? <T>The largest:</T> : null} {largest}{" "}
        {props.isMarked ? <T>Orange shows where.</T> : null}
      </p>
      {parts.here === parts.onshape ? null : (
        <p>{gt`Onshape has ${{ onshape: parts.onshape }} parts, and the preview has ${{ here: parts.here }}.`}</p>
      )}
      <p>
        <T>
          Merging brings Onshape's shape into your main workspace. Look at it first, or let the
          agent fix the draft.
        </T>
      </p>
    </>
  );
}

/** For a shape that is the same, or that nobody could compare. Never says the one for the other. */
export function ShapeAgrees({ shape }: { readonly shape: CadShapeCheck | undefined }) {
  switch (shape?._tag) {
    case "same":
      return <T>Onshape built the same shape as this computer did.</T>;
    case "not-compared":
      switch (shape.reason) {
        case "not-built-here":
          return (
            <T>
              Not compared, because this computer has no reliable shape of this part. Look at the
              model before you merge.
            </T>
          );
        case "no-shape":
          return (
            <T>
              Not compared with the preview, because Onshape did not send the shape of every part.
            </T>
          );
        case "out-of-time":
          return (
            <T>
              Not compared with the preview, because it took too long. Look at the model before you
              merge.
            </T>
          );
        case "copy-changed":
          return (
            <T>
              Not compared, because this computer's copy of the part has changed since. Look at the
              model before you merge.
            </T>
          );
        case "newer-main":
          return (
            <T>
              Not compared, because the part had changed in Onshape since the last sync. Look at the
              model before you merge.
            </T>
          );
      }
    default:
      return null;
  }
}

/** Marks the places on Onshape's shape for as long as that is on screen. */
export function useMarkedPlaces(viewer: CadViewer | null, shape: CadShapeCheck | undefined) {
  const found = differs(shape) ? shape : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React, and threads share it
  useEffect(() => {
    if (viewer === null || found === null) return;
    viewer.setFocus({
      clear: "all",
      marked: found.places.flatMap(({ faceIds }) => faceIds),
      // Where Onshape has no surface of its own to mark, such as where a hole is missing.
      boxes: found.places.filter(({ faceIds }) => faceIds.length === 0),
    });
    return () => viewer.setFocus(null);
  }, [viewer, found]);
}
