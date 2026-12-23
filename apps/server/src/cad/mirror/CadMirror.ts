import {
  type CadDraft,
  type CadDraftAuthor,
  type CadDraftVersion,
  type CadDraftVersionSummary,
  type CadError,
  type CadImportInput,
  type CadLocalCopyStatus,
  type CadLocalError,
  CadNotAvailableError,
  type CadReadDraftVersionInput,
  type CadSyncInput,
  type CadThreadInput,
  type CadUpdateDraftInput,
  type CadUpdateDraftResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** Each thread's local copy of a Part Studio and the draft edited in it. */
export class CadMirror extends Context.Service<
  CadMirror,
  {
    readonly importPartStudio: (input: CadImportInput) => Effect.Effect<void, CadError>;
    readonly sync: (input: CadSyncInput) => Effect.Effect<void, CadError>;
    readonly readDraft: (input: CadThreadInput) => Effect.Effect<CadDraft, CadLocalError>;
    readonly updateDraft: (
      input: CadUpdateDraftInput,
      author: CadDraftAuthor,
    ) => Effect.Effect<CadUpdateDraftResult, CadLocalError>;
    readonly readHistory: (
      input: CadThreadInput,
    ) => Effect.Effect<ReadonlyArray<CadDraftVersionSummary>, CadLocalError>;
    readonly readDraftVersion: (
      input: CadReadDraftVersionInput,
    ) => Effect.Effect<CadDraftVersion, CadLocalError>;
    readonly status: (input: CadThreadInput) => Stream.Stream<CadLocalCopyStatus, CadLocalError>;
  }
>()("t3/cad/mirror/CadMirror") {}

const notAvailable = () => Effect.fail(new CadNotAvailableError());

export const layer = Layer.succeed(CadMirror)({
  importPartStudio: notAvailable,
  sync: notAvailable,
  readDraft: notAvailable,
  updateDraft: notAvailable,
  readHistory: notAvailable,
  readDraftVersion: notAvailable,
  status: () => Stream.fail(new CadNotAvailableError()),
});
