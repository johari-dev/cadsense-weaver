import * as Schema from "effect/Schema";

import { Positive, Source, type Group } from "./study.ts";

export const Mode = Schema.Struct({
  value: Schema.Literals(["standard", "FOC"]),
  source: Source,
}).annotate({
  description:
    "Operating mode for this scenario. CAD alone cannot tell. Mark a hypothetical choice as an assumption.",
});

export const Goal = Schema.Struct({
  speed: Positive.annotate({ description: "Target output speed magnitude." }),
  unit: Schema.Literals(["rpm", "mm/s"]),
  source: Source,
  travel: Schema.optionalKey(
    Schema.Struct({ distance: Positive, unit: Schema.Literals(["deg", "mm"]), source: Source }),
  ),
  includesBranches: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Set true only if resistance and any inertia include all other groups driven from this path, reflected to the requested output.",
    }),
  ),
  load: Schema.optionalKey(
    Schema.Struct({
      resistance: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      unit: Schema.Literals(["N m", "N"]),
      source: Source,
    }).annotate({
      description:
        "Total constant opposing torque or force referred to this output. Include every driven branch. Omit if unknown.",
    }),
  ),
  efficiency: Schema.optionalKey(
    Schema.Struct({ value: Positive.check(Schema.isLessThanOrEqualTo(1)), source: Source }),
  ),
  statorLimit: Schema.optionalKey(
    Schema.Struct({ amps: Positive, source: Source }).annotate({
      description:
        "Stator current cap on each motor. A battery or supply limit does not specify it.",
    }),
  ),
  inertia: Schema.optionalKey(
    Schema.Struct({
      value: Positive,
      unit: Schema.Literals(["kg m^2", "kg"]),
      source: Source,
    }).annotate({
      description:
        "Total effective inertia or mass at this output, including reflected loads, branches and rotors.",
    }),
  ),
});
export type Goal = typeof Goal.Type;

export const MotorTable = Schema.Struct({
  source: Source,
  volts: Positive,
  freeRpm: Positive,
  freeA: Positive,
  stallNm: Positive,
  stallA: Positive,
});
type MotorTable = typeof MotorTable.Type;
const reference = {
  kind: "table",
  detail:
    "WPILib 2026.2.1 DCMotor, per motor. https://github.com/wpilibsuite/allwpilib/blob/v2026.2.1/wpimath/src/main/java/edu/wpi/first/math/system/plant/DCMotor.java#L295-L329",
} as const;

export function tableFor(
  motor: Group["motor"],
  mode: typeof Mode.Type | undefined,
): MotorTable | null {
  if (!mode) return null;
  const rated = { source: reference, volts: 12, freeA: 2 };
  const foc = mode.value === "FOC";
  switch (motor?.model?.toLowerCase()) {
    case "kraken x60":
      return foc
        ? { ...rated, freeRpm: 5800, stallNm: 9.37, stallA: 483 }
        : { ...rated, freeRpm: 6000, stallNm: 7.09, stallA: 366 };
    case "kraken x44":
      return foc
        ? { ...rated, freeRpm: 7368, stallNm: 5.01, stallA: 329 }
        : { ...rated, freeRpm: 7758, stallNm: 4.11, stallA: 279 };
    default:
      return null;
  }
}

// Relative slack for rounded ratios and normalized torque margins, not a physical allowance.
export const rounding = 1e-12;

interface Findings {
  readonly missingLoads: boolean;
  readonly ruledOut: string[];
  readonly unknowns: string[];
  readonly notes: string[];
}

/** At 12 V the torque line falls from stall to zero. Limit it again by stator current.
 * Speeds and resistance refer to the selected output, including any reflected loads.
 */
export function underLoad(
  table: MotorTable,
  count: number,
  unloadedSpeed: number,
  goal: Goal,
  findings: Findings,
) {
  const { ruledOut, unknowns, notes } = findings;
  const { speed, load, efficiency, statorLimit, inertia } = goal;
  const { freeRpm, freeA, stallA, stallNm } = table;
  const fraction = speed / unloadedSpeed;
  const requiredMotorRpm = fraction * freeRpm;
  const ceiling = statorLimit ? Math.min(1, (statorLimit.amps - freeA) / (stallA - freeA)) : 1;
  const result = { requiredMotorRpm, requiredStatorA: null, secondsToSpeed: null };
  if (fraction > 1 + rounding)
    ruledOut.push("Requested speed exceeds the nominal unloaded ceiling.");
  if (ceiling <= 0) ruledOut.push("The stator current cap leaves no starting torque on this line.");
  if (!statorLimit)
    unknowns.push(
      "Per-motor stator current cap unknown. Only the full-voltage envelope can be tested.",
    );
  if (findings.missingLoads) return result;
  if (!load || !efficiency) {
    unknowns.push("Supply total output resistance and transmission efficiency for a load check.");
    return result;
  }
  // Power balance at the nominal free speed converts the torque scale, not the torque
  // actually available there. For slides this gives newtons, for shafts N m.
  const freeSI = goal.unit === "rpm" ? (unloadedSpeed * Math.PI) / 30 : unloadedSpeed / 1000;
  const effort = (count * stallNm * efficiency.value * ((freeRpm * Math.PI) / 30)) / freeSI;
  const needed = load.resistance / effort;
  if (!(effort > 0 && Number.isFinite(effort)) || (load.resistance > 0 && !needed)) return null;
  if (needed > 1 + rounding)
    ruledOut.push("The resistance exceeds the full bank's nominal stall effort.");
  if (ceiling - needed <= rounding * ceiling && ceiling > 0 && ceiling < 1)
    ruledOut.push("The stator current cap leaves no starting margin against this load.");
  const margin = 1 - fraction - needed;
  if (fraction <= 1 + rounding && margin < -rounding)
    ruledOut.push("Insufficient torque at the requested speed even without a current cap.");
  if (Math.abs(margin) <= rounding)
    notes.push("At or near the equilibrium speed. No finite time to speed can be established.");
  if (!inertia) unknowns.push("Effective output inertia or mass is needed for time to speed.");
  const requiredStatorA =
    needed > 1 + rounding ? null : freeA + Math.min(1, needed) * (stallA - freeA);
  if (!inertia || !statorLimit || ruledOut.length || margin <= rounding)
    return { ...result, requiredStatorA };
  // Integrate J dv / (available effort - resistance) in SI. The cap gives constant
  // acceleration up to the knee, then the voltage-limited line gives a logarithm.
  const capped = Math.min(fraction, 1 - ceiling);
  const timeScale = (inertia.value * freeSI) / effort;
  const secondsToSpeed =
    timeScale * (capped / (ceiling - needed) + Math.log1p((fraction - capped) / margin));
  return { requiredMotorRpm, requiredStatorA, secondsToSpeed };
}
