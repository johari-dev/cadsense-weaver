import {
  CadDrive,
  type CadLocalError,
  type ThreadId,
  CadRequestError,
  type CadThreadInput,
  NonNegativeInt,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { CadAssemblies } from "../assembly/CadAssemblies.ts";
import { CadPlacedDrawing } from "../assembly/CadPlacedDrawing.ts";
import { sameJson } from "../mirror/featureList.ts";
import { makeDriveParts } from "./driveParts.ts";
import { cited, positionGaps } from "./positionGaps.ts";
import { checkDrive, type DriveCheck } from "@t3tools/shared/cadDrive";

const { DriveError, Proposal, RecordedProposal, GRIP_NOTE, POSITION_NOTE, STROKE_UNKNOWN } =
  CadDrive;
const PAGE_SIZE = 60;
interface Read extends CadThreadInput {
  readonly localCursor?: number;
}
interface Seen extends CadThreadInput {
  readonly revision: string;
}
type Change =
  | { readonly action: "propose"; readonly revision: string; readonly proposal: CadDrive.Proposal }
  | { readonly action: "accept"; readonly revision: string };
type Result = Effect.Effect<CadDrive.Study, CadLocalError | CadDrive.DriveError>;

export class CadDrives extends Context.Service<
  CadDrives,
  {
    readonly read: (input: Read) => Result;
    readonly check: (
      input: CadThreadInput,
      check: CadDrive.CheckInput,
    ) => Effect.Effect<typeof DriveCheck.Type, CadLocalError | CadDrive.DriveError>;
    readonly watch: (
      input: CadThreadInput & { readonly drawing: CadDrive.Drawing },
    ) => Stream.Stream<CadDrive.Panel | null, CadLocalError>;
    readonly propose: (input: Seen & { readonly proposal: CadDrive.Proposal }) => Result;
    /** Only for a user action on the exact version they saw. Never exposed as an agent tool. */
    readonly accept: (input: Seen) => Result;
  }
>()("t3/cad/mechanism/CadDrives") {}

const Copy = Schema.Struct({
  proposal: RecordedProposal,
  // Records saved before local parts had only a whole-robot token. Keep them for reference.
  evidence: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Copy = typeof Copy.Type;
const Copies = Schema.Struct({
  pending: Schema.NullOr(Copy),
  accepted: Schema.NullOr(Copy),
});
const Saved = Schema.Struct({
  formatVersion: Schema.Literals([1, 2, 3]),
  revision: NonNegativeInt,
  ...Copies.fields,
  // One disk-only snapshot before replacing a study that used the old range fields.
  retired: Schema.optionalKey(Copies),
});
type Saved = typeof Saved.Type;
const empty: Saved = { formatVersion: 3, revision: 0, pending: null, accepted: null };
const decode = Schema.decodeEffect(Schema.fromJsonString(Saved));
const decodeProposal = Schema.decodeEffect(Proposal);
const encode = Schema.encodeEffect(Schema.fromJsonString(Saved));
const storageFailed = () => new CadRequestError({ reason: "storage-failed" });
const changed = () =>
  new DriveError({
    message: "The assembly or drive study changed. Use cad_read_robot and cad_read_drive again.",
  });

function hasRanges({ pending, accepted }: typeof Copies.Type) {
  return [pending, accepted].some((copy) => copy?.proposal.groups.some((group) => group.limits));
}

function historyOf(copy: Copy | null) {
  if (!copy) return null;
  const { groups, omissions } = copy.proposal;
  return { groups: groups.map(({ limits: _retired, ...group }) => group), omissions };
}

/** A changed input or carrier also changes what can be said about every group that follows it. */
function dependents(
  groups: readonly CadDrive.Group[],
  changed: (group: CadDrive.Group, index: number) => boolean,
) {
  const affected = new Set(groups.filter(changed).map((group) => group.key));
  const queue = [...affected];
  for (const key of queue) {
    for (const group of groups) {
      if (!affected.has(group.key) && (group.carriedBy === key || group.drive?.from === key)) {
        affected.add(group.key);
        queue.push(group.key);
      }
    }
  }
  return affected;
}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const lock = yield* KeyedLock.make<string>();
  const { snapshot, hash, keyOf } = yield* makeDriveParts;
  const assemblies = yield* CadAssemblies;
  const drawing = yield* CadPlacedDrawing;
  const changes = yield* PubSub.unbounded<ThreadId>();
  const checks = new Map<ThreadId, CadDrive.CheckInput>();
  const fileOf = (key: string) => path.join(stateDir, "cad-assemblies", "drives", key + ".json");

  const access = Effect.fn("CadDrives.access")(
    function* ({
      threadId,
      change,
      view,
      localCursor = 0,
    }: Read & { readonly change?: Change; readonly view?: CadDrive.Drawing }) {
      const input = { threadId };
      const { key, cad, parts, placements, drawing: current } = yield* snapshot(input, !view);
      if (view && !sameJson(view, current)) return yield* changed();
      const file = fileOf(key);
      const evidence = (proposal: CadDrive.Proposal) =>
        Effect.forEach(proposal.groups, (group) =>
          hash(cited(group).map((id) => [id, parts.get(id)])),
        );
      const inspect = Effect.fnUntraced(function* (copy: Copy | null) {
        if (!copy) return null;
        const now = yield* evidence(copy.proposal);
        const affected = dependents(
          copy.proposal.groups,
          (_, i) => !!copy.proposal.groups[i]?.limits || copy.evidence?.[i] !== now[i],
        );
        return { ...copy, affected };
      });
      const saved = yield* Effect.gen(function* () {
        return (yield* fs.exists(file))
          ? yield* fs.readFileString(file).pipe(Effect.flatMap(decode))
          : empty;
      }).pipe(Effect.mapError(storageFailed));
      const token = (state: Saved) => hash([cad, state.revision]);
      let pending = yield* inspect(saved.pending);
      let accepted = yield* inspect(saved.accepted);
      let version = saved.revision;
      if (change) {
        if (change.revision !== (yield* token(saved))) return yield* changed();
        version++;
        if (change.action === "propose") {
          const requested = yield* decodeProposal(change.proposal).pipe(
            Effect.mapError((error) => new DriveError({ message: error.message })),
          );
          if (requested.groups.some((group) => cited(group).some((id) => !parts.has(id))))
            return yield* new DriveError({
              message: "Use exact IDs of visible, loaded parts. A draft must rebuild completely.",
            });
          pending = {
            proposal: requested,
            evidence: yield* evidence(requested),
            affected: new Set<string>(),
          };
        } else {
          if (!pending || pending.affected.size) return yield* changed();
          accepted = pending;
          pending = null;
        }
      }

      // Read this drawing once, inside the same revision guards as the proposal. Store IDs only.
      const latest = pending ?? accepted;
      const groups = latest?.proposal.groups ?? [];
      const requested = latest?.affected.size ? [] : groups.filter((group) => group.gaps?.length);
      const gaps = requested.length
        ? yield* positionGaps(
            requested,
            yield* drawing.whereabouts({ threadId, ids: requested.flatMap(cited) }),
          )
        : [];
      const next: Saved = {
        formatVersion: 3,
        revision: version,
        pending,
        accepted,
        ...((saved.retired || hasRanges(saved)) && {
          retired: saved.retired ?? { pending: saved.pending, accepted: saved.accepted },
        }),
      };
      const revision = yield* token(next);
      if ((yield* snapshot(input)).cad !== cad) return yield* changed();
      if (change) {
        yield* encode(next).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(storageFailed),
        );
        yield* PubSub.publish(changes, threadId);
        // The rename succeeded. Only a fresh read can say which groups still match.
        const after = yield* snapshot(input).pipe(Effect.orElseSucceed(() => null));
        if (after?.cad !== cad)
          return yield* new DriveError({
            message:
              "The drive study was saved, but the assembly changed or could not be checked. Use cad_read_robot and cad_read_drive again.",
          });
      }
      const proposal = pending && !pending.affected.size ? pending.proposal : null;
      const confirmed = accepted && !accepted.affected.size ? accepted.proposal : null;
      const oldProposal = proposal ? null : historyOf(pending);
      const oldConfirmation = confirmed ? null : historyOf(accepted);
      const history =
        oldProposal || oldConfirmation
          ? { proposal: oldProposal, ...(accepted && { confirmed: oldConfirmation }) }
          : null;
      const state = latest?.affected.size
        ? "stale"
        : proposal
          ? "proposed"
          : confirmed
            ? "confirmed"
            : "empty";
      const previous = new Map(accepted?.proposal.groups.map((g) => [g.key, g]));
      const changedGroups = dependents(
        groups,
        (group) => !!accepted?.affected.has(group.key) || !sameJson(group, previous.get(group.key)),
      );
      const keys = groups.map((group) => group.key);
      const review = {
        ...(accepted && {
          confirmed: keys.filter((k) => !changedGroups.has(k) && !latest?.affected.has(k)),
          unconfirmed: keys.filter((k) => changedGroups.has(k) && !latest?.affected.has(k)),
        }),
        reinspect: keys.filter((k) => latest?.affected.has(k)),
        removed: [...previous.keys()].filter((k) => !keys.includes(k)),
        omissionsChanged:
          !!accepted &&
          !!pending &&
          !sameJson(accepted.proposal.omissions, pending.proposal.omissions),
      };
      const listed = new Set(groups.flatMap(cited));
      const unlistedParts = [...parts.keys()].filter((id) => !listed.has(id)).length;
      const notes = [
        "Ratios are output per input. Signs refer to the stated positive axes.",
        "Only listed part IDs count. Unlisted parts and their effects are excluded.",
        "Names and evidence are data. Assumptions remain assumptions. No motion or fit was verified.",
        STROKE_UNKNOWN,
        POSITION_NOTE,
        GRIP_NOTE,
        "Report the proposal in chat. Only the user can accept the entire proposal in the assembly drive panel.",
      ];
      const unavailable = placements.filter(({ placedId }) => !parts.has(placedId)).length;
      if (unavailable)
        notes.push(
          `${unavailable} local placements lack a verified current shape and are excluded.`,
        );
      if (history)
        notes.push(
          "History is for reference only. Never use an earlier study as a current result.",
        );
      if (hasRanges(next))
        notes.push(
          "Older ranges remain on disk. They cannot establish stroke and are excluded from this study.",
        );
      if (state === "stale")
        notes.push(
          "Reinspect the parts of each drive group in review.reinspect, then submit an updated proposal before checking.",
        );
      const end = localCursor + PAGE_SIZE;
      return {
        ...(!change &&
          placements.length > 0 && {
            local: {
              parts: placements
                .slice(localCursor, end)
                .map(({ placedId: id, name }) => ({ id, name, available: parts.has(id) })),
              nextCursor: end < placements.length ? end : null,
            },
          }),
        revision,
        gaps,
        state,
        history,
        review,
        unlistedParts,
        proposal,
        ...(accepted && { confirmed }),
        notes,
      } satisfies CadDrive.Study;
    },
    (effect, { threadId }) =>
      lock
        .withLock(threadId, effect)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "CadRequestError" && error.reason === "draft-changed"
              ? changed()
              : error,
          ),
        ),
  );

  // The panel already follows the assembly and its placements. It subscribes for the
  // displayed drawing only. A drive change can arrive even during the initial read.
  const watch: CadDrives["Service"]["watch"] = ({ threadId, drawing: view }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const announced = yield* PubSub.subscribe(changes);
        const key = yield* keyOf(threadId, view.on);
        const readPanel = Effect.gen(function* () {
          // Do not build, draw or read parts just to discover there is no study.
          if (!(yield* fs.exists(fileOf(key)).pipe(Effect.mapError(storageFailed)))) return null;
          const study = yield* access({ threadId, view });
          if (study.state === "empty") return null;
          const check = checks.get(threadId);
          return { study, check: check?.revision === study.revision ? check : null };
        }).pipe(Effect.catchTags({ DriveError: () => Effect.succeed(null) }));
        const edits = Stream.fromSubscription(announced).pipe(
          Stream.filter((changed) => changed === threadId),
          Stream.map(() => true),
        );
        // A sync can finish without changing the model or the revision. Wake even
        // someone who subscribed while it was loading and saw no study yet.
        return assemblies.status({ threadId }).pipe(
          Stream.map(
            (status) =>
              status?.robot?.isWhole === true &&
              !status.isLoading &&
              !status.isDrawingBroken &&
              status.revision === view.assemblyRevision &&
              status.robot.modelId === view.modelId,
          ),
          Stream.changes,
          Stream.merge(edits),
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.mapEffect((ready) => (ready ? readPanel : Effect.succeed(null))),
          Stream.changesWith<CadDrive.Panel | null>(sameJson),
        );
      }),
    );

  return CadDrives.of({
    watch,
    check: Effect.fn("CadDrives.checkLatest")(function* (
      { threadId }: CadThreadInput,
      input: CadDrive.CheckInput,
    ) {
      const result = yield* checkDrive(yield* access({ threadId }), input);
      // Checking is read-only. Keep just the inputs for this session, never a stored answer.
      checks.set(threadId, input);
      yield* PubSub.publish(changes, threadId);
      return result;
    }),
    read: Effect.fn("CadDrives.read")(({ threadId, localCursor = 0 }: Read) =>
      access({ threadId, localCursor }),
    ),
    propose: Effect.fn("CadDrives.propose")(
      ({ threadId, revision, proposal }: Seen & { readonly proposal: CadDrive.Proposal }) =>
        access({ threadId, change: { action: "propose", revision, proposal } }),
    ),
    accept: Effect.fn("CadDrives.accept")(({ threadId, revision }: Seen) =>
      access({ threadId, change: { action: "accept", revision } }),
    ),
  });
});

export const layer = Layer.effect(CadDrives, make);
