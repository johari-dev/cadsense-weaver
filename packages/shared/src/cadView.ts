import type { CadViewDirection } from "@t3tools/contracts";

/** Radians. At either pole the azimuth still determines which way the screen is turned. */
export function cameraAxes(azimuth: number, elevation: number) {
  const ca = Math.cos(azimuth);
  const sa = Math.sin(azimuth);
  const ce = Math.cos(elevation);
  const se = Math.sin(elevation);
  return {
    back: [ce * ca, ce * sa, se],
    right: [-sa, ca, 0],
    up: [-se * ca, -se * sa, ce],
  } as const;
}

function direction(axis: readonly number[]) {
  const largest = Math.max(...axis.map(Math.abs));
  const nearest = axis
    .flatMap((value, index) =>
      largest - Math.abs(value) < 1e-8 ? [(value < 0 ? "-" : "+") + "XYZ"[index]] : [],
    )
    .join(" and ");
  if (largest > 1 - 1e-12) return nearest;
  const vector = axis.map((value) => {
    const n = Math.round(value * 1000) / 1000;
    return n > 0 ? "+" + n : String(n);
  });
  return `(${vector.join(", ")}) nearest ${nearest}`;
}

export function screenDirections({ azimuth, elevation }: CadViewDirection) {
  const { back, right, up } = cameraAxes((azimuth * Math.PI) / 180, (elevation * Math.PI) / 180);
  const look =
    elevation === 90 ? "down (-Z)" : elevation === -90 ? "up (+Z)" : direction(back.map((v) => -v));
  return `On the user's screen at send: looking ${look}, right = ${direction(right)}, up = ${direction(up)}.`;
}

export function cadViewNote(view: CadViewDirection, explicitCamera = false) {
  // A follow-up can overlap a tool call for the earlier message. Both need exact angles.
  const camera = JSON.stringify({ azimuth: view.azimuth, elevation: view.elevation });
  const views = explicitCamera ? `[${camera}]` : `["user"] (if ambiguous, [${camera}])`;
  return `[${screenDirections(view)} For the following message only, interpret left, right, top, bottom and front in their view unless they name a standard view. Use views: ${views} in cad_view or cad_view_robot. Describe your pick in their terms, e.g. "the pod at the top left of your view".]`;
}
