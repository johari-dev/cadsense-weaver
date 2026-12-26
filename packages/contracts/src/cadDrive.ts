import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CadPlacedOn } from "./cadPlacing.ts";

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

export const STROKE_UNKNOWN = "Usable stroke is unknown. No motion was simulated.";
export const POSITION_NOTE =
  "Report only the gap between the two named bounding boxes in this position. Boxes may be oversized. Treat closerBox as a warning among listed parts only. Neither overlap nor a missing warning establishes contact or clearance. Never infer travel, stops or gaps in other positions.";
export const GRIP_NOTE =
  "Where surfaces grip and move something, describe their directions. Any effect on what they touch requires an explicit assumption about grip and slip.";

const NamedPart = Schema.Struct({ id: Note, name: Schema.String });
export const PositionGap = Schema.Struct({
  group: Key,
  from: NamedPart,
  to: NamedPart,
  boxGapMm: Schema.NullOr(Positive),
  closerBox: Schema.NullOr(NamedPart),
});

// MCP normally discards extra fields. Keep them for validation on the group,
// gap pair and goal so callers can see that the old inputs are rejected.
function driveInput<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]).check(
    Schema.makeFilter((value) => {
      const extra = Object.keys(value).find((key) => !Object.hasOwn(fields, key));
      return extra === undefined || `Unexpected drive field "${extra}". ${STROKE_UNKNOWN}`;
    }),
  );
}

export const Group = driveInput({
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
        description: "Positive direction in the assembly's XYZ. Use the right hand for rotations.",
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
  gaps: Schema.optionalKey(
    Schema.Array(driveInput({ from: Note, to: Note }))
      .check(Schema.isMaxLength(8))
      .annotate({
        description:
          "Optional box gaps in this position only. Give a part ID in this group and another outside it. The tool supplies names and distances. Never supply a stroke or stop angle.",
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
  for (const { key, kind, axis, gaps, drive, motor, carriedBy, pieces: members } of groups) {
    if (axis && !(Math.hypot(...axis.direction) > 0)) return "An axis needs a nonzero direction.";
    if (kind === "fixed" && (axis || drive || carriedBy))
      return "A fixed group has no motion or carrier.";
    if (!axis && motor?.facing.some((face) => face !== "unknown"))
      return "Give an axis before stating shaft directions.";
    if (motor && (kind !== "motor" || motor.facing.length !== members.length))
      return "Give the facing of each motor, only on a motor group.";
    if (gaps?.some(({ from, to }) => !members.includes(from) || members.includes(to)))
      return "A gap needs one ID from the group and one outside it.";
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
// Earlier files may still contain ranges. Only the store can read them, to retain old work.
const RecordedGroup = Schema.Struct({
  ...Group.schema.fields,
  limits: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.Literal("estimated")),
      unit: Schema.Literals(["deg", "mm"]),
      min: Schema.Finite,
      max: Schema.Finite,
      source: Source,
      compared: Schema.optionalKey(
        Schema.Array(Schema.Struct({ id: Note, name: Schema.optionalKey(Schema.String) })).check(
          Schema.isMinLength(2),
          Schema.isMaxLength(20),
        ),
      ),
    }),
  ),
});
export const RecordedProposal = Schema.Struct({
  ...Description.fields,
  groups: Schema.Array(RecordedGroup).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
}).check(Schema.makeFilter(problem));

export const Study = Schema.Struct({
  gaps: Schema.Array(PositionGap),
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

export const Mode = Schema.Struct({
  value: Schema.Literals(["standard", "FOC"]),
  source: Source,
}).annotate({
  description:
    "Operating mode for this scenario. CAD alone cannot tell. Mark a hypothetical choice as an assumption.",
});

export const Goal = driveInput({
  speed: Positive.annotate({ description: "Target output speed magnitude." }),
  unit: Schema.Literals(["rpm", "mm/s"]),
  source: Source,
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

export const CheckInput = Schema.Struct({
  revision: Schema.String,
  output: Key.annotate({ description: "Moving group key, not a part ID." }),
  mode: Schema.optionalKey(Mode),
  goal: Schema.optionalKey(Goal),
});
export type CheckInput = typeof CheckInput.Type;

/** The drawing on screen. A different sync, placement or draft needs a fresh subscription. */
export const Drawing = Schema.Struct({
  on: CadPlacedOn,
  assemblyRevision: NonNegativeInt,
  modelId: Schema.String,
  placingRevision: NonNegativeInt,
  /** Null unless at least one part of this draft is placed on the assembly. */
  draftRevision: Schema.NullOr(NonNegativeInt),
});
export type Drawing = typeof Drawing.Type;

export const Panel = Schema.Struct({
  study: Study,
  /** Latest successful check in this session, only while its revision still matches. */
  check: Schema.NullOr(CheckInput),
});
export type Panel = typeof Panel.Type;
