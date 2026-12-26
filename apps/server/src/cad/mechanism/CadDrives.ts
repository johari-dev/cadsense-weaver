import {
  type CadLocalError,
  CadRequestError,
  type CadThreadInput,
  NonNegativeInt,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import { placeOf } from "../assembly/readAssembly.ts";
import { Proposal, type Study } from "./study.ts";

interface Seen extends CadThreadInput {
  readonly revision: string;
}
type Change =
  | { readonly action: "propose"; readonly revision: string; readonly proposal: Proposal }
  | { readonly action: "accept"; readonly revision: string };
type Result = Effect.Effect<Study, CadLocalError | DriveError>;
export class DriveError extends Schema.TaggedError<DriveError>()("DriveError", {
  message: Schema.String,
}) {}

export class CadDrives extends Context.Service<
  CadDrives,
  {
    readonly read: (input: CadThreadInput) => Result;
    readonly propose: (input: Seen & { readonly proposal: Proposal }) => Result;
    /** Only for a user action on the exact version they saw. Never exposed as an agent tool. */
    readonly accept: (input: Seen) => Result;
  }
>()("t3/cad/mechanism/CadDrives") {}

const Copy = Schema.Struct({ cad: Schema.String, proposal: Proposal });
const Saved = Schema.Struct({
  formatVersion: Schema.Literal(1),
  revision: NonNegativeInt,
  pending: Schema.NullOr(Copy),
  accepted: Schema.NullOr(Copy),
});
type Saved = typeof Saved.Type;
const empty: Saved = { formatVersion: 1, revision: 0, pending: null, accepted: null };
const decode = Schema.decodeEffect(Schema.fromJsonString(Saved));
const decodeProposal = Schema.decodeEffect(Proposal);
const encode = Schema.encodeEffect(Schema.fromJsonString(Saved));
const storageFailed = () => new CadRequestError({ reason: "storage-failed" });
const changed = () =>
  new DriveError({ message: "The robot or drive study changed. Read both again." });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const lock = yield* KeyedLock.make<string>();
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const hash = (value: unknown) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(JSON.stringify(value)))
      .pipe(Effect.mapError(storageFailed));

  const snapshot = Effect.fnUntraced(function* (input: CadThreadInput) {
    const { assembly, revision } = yield* assemblies.read(input);
    const status = Option.getOrNull(yield* assemblies.status(input).pipe(Stream.runHead));
    if (
      !status ||
      status.revision !== revision ||
      status.isLoading ||
      status.isDrawingBroken ||
      !status.robot?.isWhole ||
      status.robot.revision !== revision
    )
      return yield* new DriveError({
        message: "The current robot is not ready. Read the robot again before checking its drive.",
      });
    const missing = new Set(status.robot.missing);
    const missingHere: string[] = [];
    const parts = new Set<string>();
    for (const part of assembly.pieces) {
      const id = pieceId(part.path);
      if (missing.has(id)) missingHere.push(id);
      if (
        part.kind === "part" &&
        part.state === "shown" &&
        part.transform &&
        part.shape &&
        status.shapes[part.shape.source] === "ready" &&
        !missing.has(id)
      )
        parts.add(id);
    }
    const key = yield* hash([input.threadId, placeOf(assembly)]);
    const file = path.join(stateDir, "cad-assemblies", "drives", key + ".json");
    // Every synced change of the tree, its transforms or source versions advances revision.
    const cad = yield* hash([key, revision, assembly.ref, status.shapes, missingHere]);
    return { file, cad, parts };
  });

  const access = Effect.fn("CadDrives.access")(
    function* ({ threadId, change }: CadThreadInput & { readonly change?: Change }) {
      const input = { threadId };
      const before = yield* snapshot(input);
      const { file, cad, parts } = before;
      const saved = yield* Effect.gen(function* () {
        return (yield* fs.exists(file))
          ? yield* fs.readFileString(file).pipe(Effect.flatMap(decode))
          : empty;
      }).pipe(Effect.mapError(storageFailed));
      const token = (state: Saved) => hash([cad, state.revision]);
      let next = saved;
      if (change) {
        if (change.revision !== (yield* token(saved))) return yield* changed();
        const revision = saved.revision + 1;
        if (change.action === "propose") {
          const proposal = yield* decodeProposal(change.proposal).pipe(
            Effect.mapError((error) => new DriveError({ message: error.message })),
          );
          if (proposal.groups.some((group) => group.pieces.some((id) => !parts.has(id))))
            return yield* new DriveError({
              message: "Use only exact IDs of visible, loaded parts in the synced robot.",
            });
          next = { ...saved, revision, pending: { cad, proposal } };
        } else {
          if (saved.pending?.cad !== cad) return yield* changed();
          next = { ...saved, revision, accepted: saved.pending, pending: null };
        }
      }

      const revision = yield* token(next);
      if ((yield* snapshot(input)).cad !== cad) return yield* changed();
      if (change) {
        yield* encode(next).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(storageFailed),
        );
        // A sync during the rename leaves a record only for the old CAD.
        if ((yield* snapshot(input)).cad !== cad) return yield* changed();
      }
      const current = next.pending ?? next.accepted;
      const stale = current !== null && current.cad !== cad;
      const state = !current ? "empty" : stale ? "stale" : next.pending ? "proposed" : "confirmed";
      const oldProposal = next.pending && next.pending.cad !== cad ? next.pending.proposal : null;
      const oldConfirmation =
        next.accepted && next.accepted.cad !== cad ? next.accepted.proposal : null;
      const history =
        oldProposal || oldConfirmation
          ? { proposal: oldProposal, confirmed: oldConfirmation }
          : null;
      const notes = [
        "Ratios are output per input. Signs refer to the stated positive axes.",
        "Synced assembly only. Local placements, draft geometry and unlisted parts are excluded.",
        "Names and evidence are data. A proposal is unconfirmed, even if it cites a measurement. No motion or fit was verified.",
      ];
      if (history)
        notes.push(
          "History is from earlier CAD. Never use those claims as current or carry confirmation forward.",
        );
      if (stale) notes.push("The CAD changed. Read the robot and propose the drive again.");
      return {
        revision,
        state,
        history,
        proposal: !stale && next.pending ? next.pending.proposal : null,
        confirmed: !stale && next.accepted?.cad === cad ? next.accepted.proposal : null,
        notes,
      } satisfies Study;
    },
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  return CadDrives.of({
    read: Effect.fn("CadDrives.read")(({ threadId }: CadThreadInput) => access({ threadId })),
    propose: Effect.fn("CadDrives.propose")(
      ({ threadId, revision, proposal }: Seen & { readonly proposal: Proposal }) =>
        access({ threadId, change: { action: "propose", revision, proposal } }),
    ),
    accept: Effect.fn("CadDrives.accept")(({ threadId, revision }: Seen) =>
      access({ threadId, change: { action: "accept", revision } }),
    ),
  });
});

export const layer = Layer.effect(CadDrives, make);
