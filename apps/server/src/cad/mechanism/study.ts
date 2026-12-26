import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class DriveError extends Schema.TaggedError<DriveError>()("DriveError", {
  message: Schema.String,
}) {}

export const Key = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const Note = TrimmedNonEmptyString.check(Schema.isMaxLength(400));
export const Source = Schema.Struct({
  kind: Schema.Literals(["cad", "maker", "table", "measurement", "assumption"]),
  detail: Note.annotate({ description: "Which part, document, measurement or assumption." }),
});
const Vector = Schema.Array(Schema.Finite).check(Schema.isMinLength(3), Schema.isMaxLength(3));
export const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const Drive = Schema.Union([
  Schema.Struct({
    from: Key,
    kind: Schema.Literals(["open_belt", "crossed_belt", "external_gears"]).annotate({
      description:
        "With equally oriented parallel axes, an open belt keeps the sign and crossed belts and external gears reverse it.",
    }),
    teeth: Schema.optionalKey(Schema.Struct({ driver: PositiveInt, driven: PositiveInt })),
    source: Source,
  }),
  Schema.Struct({
    from: Key,
    kind: Schema.Literal("other"),
    magnitude: Schema.optionalKey(
      Positive.annotate({ description: "Output per input. A 5 to 1 reduction is 0.2." }),
    ),
    unit: Schema.Literals(["rev/rev", "mm/rev", "mm/mm"]),
    sense: Schema.optionalKey(
      Schema.Literals(["positive", "negative"]).annotate({
        description: "Sign of output motion for positive input, relative to the two stated axes.",
      }),
    ),
    source: Source,
  }),
]);

export const TRAVEL_NOTE =
  "Label stops and derived travel estimated beside each number. For CAD distances name the parts compared or leave travel unknown. Cite other sources directly. No sweep was run. A projecting part can stop motion earlier.";

export const Group = Schema.Struct({
  key: Key,
  kind: Schema.Literals(["fixed", "shaft", "slide", "motor"]),
  pieces: Schema.Array(Note).check(Schema.isMinLength(1), Schema.isMaxLength(50)).annotate({
    description:
      "Cite exact part IDs from cad_read_robot or cad_read_drive, including all parts used to infer the drive. For motors give exactly one ID per motor in the bank. Search numbered names for copies omitted from a long list.",
  }),
  source: Source,
  carriedBy: Schema.optionalKey(Key),
  axis: Schema.optionalKey(
    Schema.Struct({
      direction: Vector.annotate({
        description: "Positive direction in robot XYZ. Use the right hand for rotations.",
      }),
      atMm: Schema.optionalKey(Vector),
      source: Source,
    }),
  ),
  motor: Schema.optionalKey(
    Schema.Struct({
      model: Schema.optionalKey(
        Key.annotate({
          description:
            "Use the maker's model name. The built-in 12 V table covers Kraken X60 and Kraken X44. Do not infer operating mode from appearance.",
        }),
      ),
      facing: Schema.Array(Schema.Literals(["along", "against", "unknown"])).annotate({
        description:
          "One shaft per motor ID, in order, relative to the bank axis. Wiring is unknown.",
      }),
      source: Source,
    }),
  ),
  drive: Schema.optionalKey(Drive),
  limits: Schema.optionalKey(
    Schema.Struct({
      // Older studies contain plain distances. They never established clearance either.
      status: Schema.Literal("estimated").pipe(
        Schema.withDecodingDefaultKey(Effect.succeed("estimated" as const)),
      ),
      unit: Schema.Literals(["deg", "mm"]),
      min: Schema.Finite,
      max: Schema.Finite,
      source: Source,
      compared: Schema.optionalKey(
        Schema.Array(Schema.Struct({ id: Note, name: Schema.optionalKey(Schema.String) }))
          .check(Schema.isMinLength(2), Schema.isMaxLength(20))
          .annotate({
            description:
              "For a CAD estimate give the IDs of all parts compared at the stops. Names are filled in from the robot. Check projecting hardware on both sides. Omit limits if unsure.",
          }),
      ),
    }),
  ),
  mass: Schema.optionalKey(Schema.Struct({ kg: Positive, source: Source })),
});
export type Group = typeof Group.Type;

const Description = Schema.Struct({
  groups: Schema.Array(Group).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  omissions: Schema.Array(Note).check(Schema.isMaxLength(40)),
});

function problem({ groups }: typeof Description.Type) {
  const byKey = new Map(groups.map((group) => [group.key, group]));
  if (byKey.size !== groups.length) return "Give each group a different key.";
  const pieces = groups.flatMap((group) => group.pieces);
  if (new Set(pieces).size !== pieces.length) return "Assign a part ID only once.";
  for (const { key, kind, axis, limits, drive, motor, carriedBy, pieces: members } of groups) {
    if (axis && !(Math.hypot(...axis.direction) > 0)) return "An axis needs a nonzero direction.";
    if (kind === "fixed" && (axis || limits || drive || carriedBy))
      return "A fixed group has no motion or carrier.";
    if (!axis && (limits || motor?.facing.some((face) => face !== "unknown")))
      return "Give an axis before stating limits or shaft directions.";
    if (motor && (kind !== "motor" || motor.facing.length !== members.length))
      return "Give the facing of each motor, only on a motor group.";
    if (limits && (limits.min >= limits.max || limits.unit !== (kind === "slide" ? "mm" : "deg")))
      return "Give increasing limits in mm for slides or degrees for shafts.";
    if (drive) {
      const input = byKey.get(drive.from);
      if (!input || input.kind === "fixed" || kind === "motor")
        return "Drive a shaft or slide from a named moving group.";
      if (drive.kind === "other" && drive.sense && (!axis || !input.axis))
        return "Give both axes or omit the drive sense.";
      const unit = drive.kind === "other" ? drive.unit : "rev/rev";
      if (
        unit !==
        (kind === "slide" ? "mm" : "rev") + "/" + (input.kind === "slide" ? "mm" : "rev")
      )
        return "The drive units must be output per input. Use absolute travel from the base for slides.";
    }
    for (const next of [(group: Group) => group.carriedBy, (group: Group) => group.drive?.from]) {
      const seen = new Set<string>();
      let at: string | undefined = key;
      while (at !== undefined) {
        const group = byKey.get(at);
        if (!group || seen.has(at))
          return "Mounts and drives must name groups without forming loops.";
        seen.add(at);
        at = next(group);
      }
    }
  }
  return true;
}

export const Proposal = Description.check(Schema.makeFilter(problem));
export type Proposal = typeof Proposal.Type;
export const Study = Schema.Struct({
  revision: Schema.String,
  state: Schema.Literals(["empty", "proposed", "confirmed", "stale"]),
  proposal: Schema.NullOr(Proposal),
  confirmed: Schema.optionalKey(Schema.NullOr(Proposal)),
  history: Schema.NullOr(
    Schema.Struct({
      proposal: Schema.NullOr(Proposal),
      confirmed: Schema.optionalKey(Schema.NullOr(Proposal)),
    }),
  ),
  review: Schema.Struct({
    confirmed: Schema.optionalKey(Schema.Array(Key)),
    reinspect: Schema.Array(Key),
    unconfirmed: Schema.optionalKey(Schema.Array(Key)),
    removed: Schema.Array(Key),
    omissionsChanged: Schema.Boolean,
  }),
  unlistedParts: NonNegativeInt,
  local: Schema.optionalKey(
    Schema.Struct({
      parts: Schema.Array(
        Schema.Struct({ id: Schema.String, name: Schema.String, available: Schema.Boolean }),
      ),
      nextCursor: Schema.NullOr(NonNegativeInt),
    }),
  ),
  notes: Schema.Array(Schema.String),
});
export type Study = typeof Study.Type;
