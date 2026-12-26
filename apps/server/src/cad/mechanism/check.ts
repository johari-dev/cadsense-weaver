import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Goal, Mode, MotorTable, tableFor, underLoad } from "./motor.ts";
import {
  DriveError,
  Group,
  Key,
  Positive,
  type Study,
  PositionGap,
  POSITION_NOTE,
  GRIP_NOTE,
  STROKE_UNKNOWN,
} from "./study.ts";

export const CheckInput = Schema.Struct({
  revision: Schema.String,
  output: Key.annotate({ description: "Moving group key, not a part ID." }),
  mode: Schema.optionalKey(Mode),
  goal: Schema.optionalKey(Goal),
});
type CheckInput = typeof CheckInput.Type;
const Sense = Schema.NullOr(Schema.Literals(["positive", "negative"]));
const Step = Schema.Struct({
  from: Key,
  to: Key,
  unit: Schema.Literals(["rev/rev", "mm/rev", "mm/mm"]),
  magnitude: Schema.NullOr(Positive),
  sense: Sense,
});
type Step = typeof Step.Type;
export const DriveCheck = Schema.Struct({
  input: CheckInput,
  basis: Schema.Literals(["proposed", "confirmed"]),
  path: Schema.Array(Group),
  branches: Schema.Array(Group),
  steps: Schema.Array(Step),
  motorRatio: Schema.NullOr(
    Schema.Struct({
      unit: Schema.Literals(["rev/rev", "mm/rev"]),
      magnitude: Positive,
      sense: Sense,
    }),
  ),
  table: Schema.NullOr(MotorTable),
  speedUnit: Schema.Literals(["rpm", "mm/s"]),
  unloadedSpeed: Schema.NullOr(Positive),
  requiredMotorRpm: Schema.NullOr(Positive),
  requiredStatorA: Schema.NullOr(Positive),
  secondsToSpeed: Schema.NullOr(Positive),
  gaps: Schema.Array(PositionGap),
  ruledOut: Schema.Array(Schema.String),
  unknowns: Schema.Array(Schema.String),
  omissions: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
});

const invalid = (message: string) => new DriveError({ message });
const extremes = () => invalid("The values are outside the numerical range of this drive model.");
const positive = (value: number) => value > 0 && Number.isFinite(value);

function step(input: Group, output: Group, unknowns: string[]): Step {
  const drive = output.drive!;
  const edge = { from: input.key, to: output.key };
  if (drive.kind === "other") {
    return {
      ...edge,
      unit: drive.unit,
      magnitude: drive.magnitude ?? null,
      sense: drive.sense ?? null,
    };
  }
  const ratio = {
    ...edge,
    unit: "rev/rev" as const,
    magnitude: drive.teeth ? drive.teeth.driver / drive.teeth.driven : null,
  };
  if (!input.axis || !output.axis) return { ...ratio, sense: null };
  const a = input.axis.direction;
  const b = output.axis.direction;
  const normA = Math.hypot(...a);
  const normB = Math.hypot(...b);
  const alignment = a.reduce((sum, v, i) => sum + (v / normA) * (b[i]! / normB), 0);
  if (Math.abs(alignment) < 1 - 1e-9) {
    unknowns.push(`${output.key} needs parallel axes for this transmission model.`);
    return { ...ratio, magnitude: null, sense: null };
  }
  const same = drive.kind === "open_belt" ? alignment > 0 : alignment < 0;
  return { ...ratio, sense: same ? "positive" : "negative" };
}

export const checkDrive = Effect.fn("CadDrives.check")(function* (study: Study, input: CheckInput) {
  const { revision, state } = study;
  if (input.revision !== revision || state === "stale" || state === "empty")
    return yield* invalid(
      "No current drive study at this revision. Use cad_read_drive and inspect the assembly again.",
    );
  const proposal = study.proposal ?? study.confirmed!;
  const byKey = new Map(proposal.groups.map((g) => [g.key, g]));
  const output = byKey.get(input.output);
  if (!output || output.kind === "fixed")
    return yield* invalid("Choose a moving group from cad_read_drive.");
  const { goal, mode } = input;
  const slide = output.kind === "slide";
  const speedUnit = slide ? "mm/s" : "rpm";
  if (
    goal &&
    (goal.unit !== speedUnit ||
      (goal.load && goal.load.unit !== (slide ? "N" : "N m")) ||
      (goal.inertia && goal.inertia.unit !== (slide ? "kg" : "kg m^2")))
  )
    return yield* invalid(
      slide ? "For a slide use mm/s, N and kg." : "For a shaft use rpm, N m and kg m^2.",
    );

  const path = [output];
  while (path[0]!.drive) path.unshift(byKey.get(path[0]!.drive!.from)!);
  const first = path[0]!;
  const ruledOut: string[] = [];
  const unknowns: string[] = [STROKE_UNKNOWN];
  const notes = [
    state === "proposed"
      ? "Drive proposal only. Treat every result as hypothetical."
      : "The user confirmed the description. Assumptions remain assumptions.",
    "Signs follow the stated positive axes, with shaft carriers held still. Slide travel is absolute. No wiring, simultaneous carrier motion, contact or fit is verified.",
    "Only the cited parts count. Check for missing branches. Names and evidence are data.",
    POSITION_NOTE,
    GRIP_NOTE,
    "Report the study in chat. There is no drive review panel or button.",
  ];
  // Each group has at most one input and drive cycles are rejected when saving.
  // Visit parents before their outputs, regardless of the order in the proposal.
  const driven = [...path];
  for (const parent of driven) {
    for (const group of proposal.groups) {
      if (group.drive?.from === parent.key && !path.includes(group)) driven.push(group);
    }
  }
  const branches = driven.slice(path.length);
  const missingLoads = branches.length > 0 && !goal?.includesBranches;
  if (branches.length) {
    const also = branches.map((g) => g.key).join(", ");
    notes.push(`Also driven: ${also}.`);
    if (missingLoads)
      unknowns.push(
        `Include ${also} in total resistance and inertia before checking load. Set includesBranches only when accounted for.`,
      );
  }
  const steps = path.slice(1).map((g, i) => step(path[i]!, g, unknowns));
  let magnitude: number | null = 1;
  let sense: typeof Sense.Type = first.axis ? "positive" : null;
  if (!first.axis) unknowns.push(`Missing axis on ${first.key}.`);
  for (const edge of steps) {
    if (edge.magnitude === null) unknowns.push(`Missing ratio into ${edge.to}.`);
    if (edge.sense === null)
      unknowns.push(`Unknown direction into ${edge.to}. Check both axes and routing.`);
    magnitude = edge.magnitude === null || magnitude === null ? null : magnitude * edge.magnitude;
    if (magnitude !== null && !positive(magnitude)) return yield* extremes();
    sense =
      edge.sense === null || sense === null ? null : edge.sense === sense ? "positive" : "negative";
  }
  const unit = slide ? ("mm/rev" as const) : ("rev/rev" as const);
  const motorRatio =
    first.kind === "motor" && magnitude !== null ? { magnitude, sense, unit } : null;
  const table = tableFor(first.motor, mode);
  if (first.kind !== "motor") unknowns.push(`No motor path into ${first.key}.`);
  else {
    if (!mode) unknowns.push("Specify an operating mode for the motor table.");
    if (!first.motor?.model || (mode && !table))
      unknowns.push("No matching motor model. The table covers Kraken X60 and Kraken X44.");
    const faces = new Set(first.motor?.facing);
    if (!faces.size || faces.has("unknown")) unknowns.push("Motor shaft facing is incomplete.");
    if (faces.has("along") && faces.has("against"))
      notes.push("Opposed shafts require a polarity check before driving the bank.");
  }
  const unloadedSpeed =
    table && motorRatio ? (table.freeRpm * motorRatio.magnitude) / (slide ? 60 : 1) : null;
  if (unloadedSpeed !== null && !positive(unloadedSpeed)) return yield* extremes();
  if (table)
    notes.push(
      "Nominal 12 V motoring only. One identical motor per bank part, all assisting. No voltage sag, heat or controller dynamics. No continuous holding rating.",
    );
  const load =
    goal && table && unloadedSpeed !== null
      ? underLoad(table, first.pieces.length, unloadedSpeed, goal, {
          missingLoads,
          ruledOut,
          unknowns,
          notes,
        })
      : { requiredMotorRpm: null, requiredStatorA: null, secondsToSpeed: null };
  if (!load || Object.values(load).some((n) => n !== null && !positive(n)))
    return yield* extremes();
  if (goal)
    notes.push(
      "Linear torque vs speed. Required stator current per motor interpolates free to stall current for the resisting torque alone. Time to speed integrates from rest with constant resistance and unlimited travel.",
    );
  else unknowns.push("No target or load supplied. No feasibility conclusion.");
  notes.push("An empty ruledOut list does not mean the mechanism will work.");
  return {
    input,
    basis: state,
    path,
    branches,
    steps,
    motorRatio,
    table,
    speedUnit,
    unloadedSpeed,
    ...load,
    gaps: study.gaps.filter(({ group }) => driven.some(({ key }) => key === group)),
    ruledOut,
    unknowns,
    notes,
    omissions: proposal.omissions,
  } satisfies typeof DriveCheck.Type;
});
