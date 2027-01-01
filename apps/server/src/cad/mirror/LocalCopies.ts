// oxlint-disable effecttsgo/node-builtin-import -- compare file bytes and hash ids and file text
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

import {
  CadDraft,
  type CadDraftAuthor,
  type CadLocalError,
  CadDraftVersionSummary,
  CadMilestoneId,
  type CadPartLook,
  CadManifest,
  CadPartStudioRef,
  MessageId,
  CadRequestError,
  NonNegativeInt,
  OnshapeApiVersion,
  OnshapeFeature,
  OnshapeVariableTable,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type ParseError, parse as parseJsonWithErrors } from "jsonc-parser";

import * as ServerConfig from "../../config.ts";
import { isEdited } from "../batch/sameFeatureJson.ts";
import { hasSameTables, variableChangesOn } from "./variableChanges.ts";
import { contentIdOf, regainIds, sameJson, versionOf, workingListProblem } from "./featureList.ts";
import type { Edits } from "./rebaseExternal.ts";

const noneYet = Effect.succeed([]);

const { documentId, workspaceId, elementId } = CadPartStudioRef.fields;
/** A Part Studio, at whichever version. */
const PlaceInOnshape = Schema.Struct({ documentId, workspaceId, elementId });

/** A message that the agent changed the draft for. */
const Request = Schema.Struct({
  /** Versions and milestones name it by this, because there can be many. */
  id: NonNegativeInt,
  messageId: MessageId,
  /** Set for edits in a document where one message can change several parts. */
  stateId: Schema.optionalKey(CadMilestoneId),
  /** How much the draft differed after the agent's last edit for it. Null when a sync came between. */
  changes: Schema.NullOr(NonNegativeInt),
  /** The revision of the draft that is kept from before it. Null when that could not be kept. */
  before: Schema.NullOr(NonNegativeInt),
  /**
   * The milestone that holds its work as it was when the user last went back to before it. Undo and redo
   * can bring it back and take it out again, so it says nothing of whether the draft holds it.
   */
  keptIn: Schema.optionalKey(CadMilestoneId),
  /** The Part Studio that its part went to, for a part that was started here. */
  landedIn: Schema.optionalKey(PlaceInOnshape),
});
const MAX_REQUESTS = 200;

/** A version, and which messages' work it holds. */
const VersionFile = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const StoredVersion = Schema.Struct({
  ...CadDraftVersionSummary.fields,
  requests: Schema.optionalKey(Schema.Array(NonNegativeInt)),
  // Unlike requests (all work still present), this identifies this save alone.
  answerBefore: Schema.optionalKey(NonNegativeInt),
  // Content equality ignores some pick ids. Two tabs must never overwrite each other's exact picks.
  fileId: Schema.optionalKey(VersionFile),
  /** On a document step only the target tab owns the edit. A second record just mirrors its shared rows. */
  documentStep: Schema.optionalKey(Schema.Literals(["undo", "redo", "projection"])),
});

/**
 * `local-copy.json`, the copy itself, replaced in one step. The files people and agents see are
 * written from it, and written again if a crash got in between. Only the working file is read back.
 */
const StoredTab = Schema.Struct({
  /** Null for a part that was started here and has never been in Onshape. */
  manifest: Schema.NullOr(CadManifest),
  revision: NonNegativeInt,
  baseFeatures: Schema.Array(OnshapeFeature),
  workingFeatures: Schema.Array(OnshapeFeature),
  variableTables: Schema.Array(OnshapeVariableTable),
  /** Neither is in a copy that an older Weaver saved. */
  variableStudios: CadDraft.fields.variableStudios.pipe(Schema.withDecodingDefault(noneYet)),
  variableChanges: CadDraft.fields.variableChanges.pipe(Schema.withDecodingDefault(noneYet)),
  partLooks: CadDraft.fields.partLooks,
  /** False when a table that can be changed could not be reached, or an older Weaver did not look. */
  tablesRead: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  faceMakersKnown: Schema.Boolean,
  /** Newest first. Each version's edits are in `versions`, under their `fileId` or earlier `contentId`. */
  history: Schema.Array(StoredVersion),
  placementSince: CadDraft.fields.placementSince,
  /** Oldest first. Not only those in the draft: the user can bring back what was taken out. */
  requests: Schema.Array(Request).pipe(Schema.withDecodingDefault(noneYet)),
  /** Where the user went back to, while nobody has edited the draft since. */
  wentBack: Schema.optionalKey(Schema.Struct({ to: CadMilestoneId, keptIn: CadMilestoneId })),
});
export type StoredTab = typeof StoredTab.Type;

const Step = Schema.Struct({ elementId, before: VersionFile, after: VersionFile });
type Step = typeof Step.Type;
const Document = Schema.Struct({
  others: Schema.Array(StoredTab),
  undo: Schema.Array(Step),
  undoPartBlocked: Schema.optionalKey(Schema.Boolean),
  redo: Schema.Array(Step),
});
type Document = typeof Document.Type;

const StoredCopy = Schema.Struct({
  ...StoredTab.fields,
  /** This selected base still has the exact feature list read from Onshape, without recovered ids. */
  directList: Schema.optionalKey(Schema.Literal(true)),
  /** The selected tab owns the working files. All tabs and their undo order commit together. */
  document: Schema.optionalKey(Document),
  /** Digest of the working file this revision replaces. Its edits are in the draft, so it may be dropped. */
  replacedText: Schema.NullOr(Schema.String),
});
type StoredCopy = typeof StoredCopy.Type;

const decodeStoredCopy = decodeJsonResult(StoredCopy);
const Features = Schema.Array(OnshapeFeature);
/** A version of features alone is its feature list, as it was before there was anything else. */
const decodeVersion = decodeJsonResult(
  Schema.Union([
    Features,
    Schema.Struct({
      features: Features,
      variableChanges: CadDraft.fields.variableChanges,
      partLooks: CadDraft.fields.partLooks,
    }),
  ]),
);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
/** Fails with what to fix. Guessing at another encoding would change names nobody edited. */
const parseWorkingFile = (bytes: Uint8Array) =>
  Result.try({
    try: () => strictUtf8.decode(bytes),
    catch: () => ({ expected: "UTF-8", reason: "Save it again with UTF-8 encoding." }),
  }).pipe(
    Result.flatMap((text) =>
      Result.try({
        try: (): { bytes: Uint8Array; text: string; json: unknown } => ({
          bytes,
          text,
          json: JSON.parse(text),
        }),
        catch: (cause) => {
          const errors: ParseError[] = [];
          parseJsonWithErrors(text, errors, { disallowComments: true });
          const line = text.slice(0, errors[0]?.offset).split("\n").length;
          const reason = cause instanceof Error ? cause.message : String(cause);
          return { expected: "JSON", reason: `Line ${line}: ${reason}` };
        },
      }),
    ),
  );
/** A field we do not know is refused, because rewriting the file would lose it. */
const decodeWorkingFile = Schema.decodeUnknownResult(
  Schema.Struct({ revision: NonNegativeInt, features: Schema.Array(OnshapeFeature) }),
  { onExcessProperty: "error" },
);

/** A copy with the working file's direct edits taken in. */
export interface OpenCopy extends Pick<
  StoredCopy,
  | "manifest"
  | "directList"
  | "revision"
  | "baseFeatures"
  | "workingFeatures"
  | "variableTables"
  | "variableStudios"
  | "variableChanges"
  | "partLooks"
  | "tablesRead"
  | "faceMakersKnown"
  | "history"
  | "placementSince"
  | "requests"
  | "wentBack"
  | "document"
> {
  /** Why the working files say something the draft does not, or null when they agree. */
  readonly problem: string | null;
  /** Digest of the working file, when its text is in the draft and may be replaced. */
  readonly absorbed: string | null;
  /** The working file holds edits that could not join the draft. */
  readonly hasRefusedEdits: boolean;
}

/** The stored copy was read, and is not one. Trying again cannot help; replacing it can. */
export class DamagedCopyError extends Schema.TaggedError<DamagedCopyError>()(
  "DamagedCopyError",
  {},
) {}

type SketchTextOf = Pick<CadManifest["source"], "elementId" | "microversionId">;

/** What `save` replaces a copy with. The revision is chosen here. */
export type NextCopy = Pick<
  StoredCopy,
  | "manifest"
  | "baseFeatures"
  | "workingFeatures"
  | "variableTables"
  | "variableStudios"
  | "variableChanges"
  | "partLooks"
  | "tablesRead"
  | "faceMakersKnown"
>;

/** What else is said of an edit. */
export interface About {
  readonly restoreAnswer?: number;
  /** The message that the agent makes it for, and how much it has changed for that by now. */
  readonly request?: Omit<typeof Request.Type, "id" | "keptIn"> | null;
  /** It belongs to the edit before it. It takes the place of that version, so one undo takes back both. */
  readonly joinsLast?: boolean;
  readonly documentStep?: (typeof StoredVersion.Type)["documentStep"];
  /** The user goes back to a milestone, or to before a message. */
  readonly wentBack?: {
    readonly to: CadMilestoneId;
    /** The messages whose work the draft holds then. */
    readonly requests: ReadonlyArray<number>;
    /** The milestone that keeps what the draft was until now. */
    readonly keptIn: CadMilestoneId;
  };
}

/** The messages whose work is in the draft. */
export const requestsIn = ({ history }: Pick<StoredCopy, "history">) => history[0]?.requests ?? [];

/** Where a part has its place. Its version changes with every edit in Onshape. */
const placeOf = (manifest: Pick<CadManifest, "source"> | null) => {
  if (manifest === null) return null;
  const { documentId, workspaceId, elementId } = manifest.source;
  return { documentId, workspaceId, elementId };
};
/** The first version of a part that was started here, which its history keeps until it lands in Onshape. */
const startOf = ({ baseFeatures, history }: Pick<StoredCopy, "baseFeatures" | "history">) =>
  baseFeatures.length === 0 ? (history.at(-1)?.revision ?? 0) : Infinity;

/** The messages of `copy`, where those for a part started here say that it is at `landedIn` now. */
const landedAt = (
  { requests, ...copy }: Pick<StoredCopy, "requests" | "baseFeatures" | "history">,
  landedIn: typeof PlaceInOnshape.Type,
) =>
  requests.map((one) =>
    one.before !== null && one.before >= startOf(copy) ? { ...one, landedIn } : one,
  );

/** Whether a message changed the part that is open, for one that was made for a part started here. */
export const isForPart = (
  { before, landedIn }: typeof Request.Type,
  copy: Pick<StoredCopy, "manifest" | "baseFeatures" | "history">,
) =>
  (before !== null && before >= startOf(copy)) ||
  (landedIn !== undefined && sameJson(landedIn, placeOf(copy.manifest)));

const WORKING_FILE = "features.json";
/** Text that could not join the draft is kept beside the working file under this name, never dropped. */
const REJECTED_PREFIX = "features.rejected-";

const MAX_VERSIONS = 50;

const versionFile = (version: typeof StoredVersion.Type) => version.fileId ?? version.contentId;

/** When the second tab joins, inherit the first one's existing undo and redo chains. */
const chain = (tab: StoredTab, way: "undoTo" | "redoTo") => {
  const steps: Step[] = [];
  if (!tab.manifest) return steps;
  let here = tab.history[0];
  for (let i = 0; here && i < tab.history.length; i++) {
    const revision: number | null = here[way];
    const next = tab.history.find((version) => version.revision === revision);
    if (!next) break;
    const [before, after] = way === "undoTo" ? [next, here] : [here, next];
    steps.push({
      elementId: tab.manifest.source.elementId,
      before: versionFile(before),
      after: versionFile(after),
    });
    here = next;
  }
  return steps;
};

/** A tab owns only the rows of the tables it can edit. Others keep their values. */
export const sharedValues = (
  tab: Pick<NextCopy, "variableStudios">,
  others: readonly Pick<NextCopy, "variableStudios" | "variableChanges">[],
) => {
  const ids = new Set(tab.variableStudios.map(({ elementId }) => elementId));
  const values = new Map<string, CadDraft["variableChanges"][number]>();
  for (const other of others) {
    const changed = other.variableStudios.filter(
      ({ elementId }) =>
        ids.has(elementId) && other.variableChanges.some((value) => value.elementId === elementId),
    );
    if (!hasSameTables(tab.variableStudios, changed)) return null;
    for (const value of other.variableChanges)
      if (ids.has(value.elementId)) {
        const key = JSON.stringify([value.elementId, value.name]);
        if (values.has(key) && !sameJson(values.get(key), value)) return null;
        values.set(key, value);
      }
  }
  return variableChangesOn(tab.variableStudios, [...values.values()]);
};

export const project = (
  source: Pick<NextCopy, "variableStudios" | "variableChanges">,
  target: StoredTab,
) => {
  const ids = new Set(source.variableStudios.map(({ elementId }) => elementId));
  const untouched = target.variableChanges.filter(({ elementId }) => !ids.has(elementId));
  const values = sharedValues(target, [source]);
  if (values === null) return null;
  const variableChanges = variableChangesOn(target.variableStudios, [...untouched, ...values]);
  return variableChanges && { ...target, variableChanges };
};

const park = (
  {
    document,
    absorbed: _digest,
    problem: _problem,
    hasRefusedEdits: _refused,
    ...current
  }: OpenCopy,
  selected: StoredTab | undefined,
): Document | undefined => {
  const undo = document?.undo ?? chain(current, "undoTo");
  const redo = document?.redo ?? chain(current, "redoTo");
  const others = (document?.others ?? []).filter((tab) => tab !== selected);
  // A clean tab without any history can follow main on the next click. In particular
  // a derived part can change when a different tab is edited in Onshape.
  const belongs = (step: Step) => step.elementId === current.manifest?.source.elementId;
  if (
    current.variableChanges.length ||
    current.partLooks?.length ||
    current.requests.length ||
    // Undoing a sent change and then clearing redo must not drop the tab before the merge lands.
    current.history.some((version) => version.contentId !== current.history[0]?.contentId) ||
    undo.some(belongs) ||
    redo.some(belongs) ||
    isEdited(current.baseFeatures, current.workingFeatures)
  )
    others.unshift(current);
  return others.length || undo.length || redo.length ? { others, undo, redo } : undefined;
};

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
/**
 * Where undo and redo lead from a new version, given the one before it. Going back to where undo led
 * is an undo, so it passes on that version's own undo, and the way back becomes redo. Redo mirrors it.
 */
const stepsFrom = (
  previous: CadDraftVersionSummary | undefined,
  contentId: string,
  history: ReadonlyArray<CadDraftVersionSummary>,
): Pick<CadDraftVersionSummary, "undoTo" | "redoTo"> => {
  if (previous === undefined) return { undoTo: null, redoTo: null };
  const { revision, undoTo, redoTo } = previous;
  if (contentId === previous.contentId) return { undoTo, redoTo };
  const undone = history.find((version) => version.revision === undoTo);
  if (contentId === undone?.contentId) return { undoTo: undone.undoTo, redoTo: revision };
  const redone = history.find((version) => version.revision === redoTo);
  if (contentId === redone?.contentId) return { undoTo: revision, redoTo: redone.redoTo };
  return { undoTo: revision, redoTo: null };
};
const versionText = (
  features: ReadonlyArray<OnshapeFeature>,
  variableChanges: CadDraft["variableChanges"],
  partLooks: ReadonlyArray<CadPartLook>,
) =>
  JSON.stringify(
    variableChanges.length === 0 && partLooks.length === 0
      ? features
      : { features, variableChanges, ...(partLooks.length > 0 && { partLooks }) },
  );
const render = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const storageFailed = (cause: unknown) =>
  Effect.logError("The CAD local copy could not be read or saved.", { cause }).pipe(
    Effect.andThen(Effect.fail(new CadRequestError({ reason: "storage-failed" }))),
  );
const orNullIfMissing = <A, R>(read: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  read.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );

/**
 * The folder with `base` and `working`, for agents that edit the draft with file tools. It is in the
 * state directory, where no repository can commit it and no worktree cleanup deletes it. Hashed,
 * because a thread id can hold any character and be longer than a file name may be.
 */
export const filesDirectory = (path: Path.Path, stateDir: string, threadId: ThreadId) =>
  path.join(stateDir, "cad", "copies", digest(threadId).slice(0, 32), "files");

/**
 * Opens and saves copies. Callers hold the thread's lock from `open` to `save`, which keeps other
 * callers out. Nothing can keep an agent's file tools out, so `save` is given the copy the caller
 * looked at and treats any text that arrived since as unseen.
 */
export const make = Effect.fn("LocalCopies.make")(function* (options: {
  /** Runs before an edit from the working files makes `copy` into `next`, which agents alone do. */
  readonly beforeFilesEdit: (
    threadId: ThreadId,
    copy: StoredCopy,
    next: StoredCopy,
    /** When the file was saved, in milliseconds. */
    savedAt: number,
  ) => Effect.Effect<About["request"]>;
  /** Such an edit was saved, which nobody asked this for. */
  readonly afterFilesEdit: (threadId: ThreadId) => Effect.Effect<unknown>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeAtomically = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const pathsOf = (threadId: ThreadId) => {
    const files = filesDirectory(path, config.stateDir, threadId);
    const root = path.dirname(files);
    const working = path.join(files, "working");
    return {
      threadId,
      stored: path.join(root, "local-copy.json"),
      staged: path.join(root, "next-working.json"),
      repair: path.join(root, "repaired-working.json"),
      displaced: path.join(root, "displaced-working.json"),
      versions: path.join(root, "versions"),
      milestones: path.join(root, "milestones"),
      requests: path.join(root, "requests"),
      baseFeatures: path.join(files, "base", "features.json"),
      variables: path.join(files, "base", "variables.json"),
      working,
      workingFeatures: path.join(working, WORKING_FILE),
    };
  };
  type Paths = ReturnType<typeof pathsOf>;

  const rejectedFiles = (paths: Paths) =>
    Effect.map(fs.readDirectory(paths.working), (names) =>
      names.filter((name) => name.startsWith(REJECTED_PREFIX)),
    );

  const rejectedProblem = (names: ReadonlyArray<string>) =>
    names.length === 0
      ? null
      : `Edits kept in working/${names.join(", working/")} are not in the draft: they were invalid, or were saved over a newer draft. They can also be for another part, which was open in this chat before. If they are for the part that is open now, make them again in working/${WORKING_FILE}, then delete the kept file. If not, or if nobody can tell, leave both files alone. The user decides whether the kept file may be deleted.`;

  type FilesState = Pick<OpenCopy, "problem" | "absorbed" | "hasRefusedEdits">;
  const inDraft = (absorbed: string, rejected: ReadonlyArray<string>): FilesState => ({
    problem: rejectedProblem(rejected),
    absorbed,
    hasRefusedEdits: false,
  });

  /** The revision tells a save made from this draft apart from one made from an older draft. */
  const workingText = (copy: StoredCopy) =>
    render({ revision: copy.revision, features: copy.workingFeatures });

  /** Drops the working file that was moved out of the way, or keeps it when the draft lacks its text. */
  const settleDisplaced = Effect.fn("LocalCopies.settleDisplaced")(function* (
    paths: Paths,
    copy: StoredCopy,
    unfinished: boolean,
  ) {
    const text = yield* orNullIfMissing(fs.readFileString(paths.displaced));
    if (text === null) return;
    if (unfinished && digest(text) === copy.replacedText) return yield* fs.remove(paths.displaced);
    const taken = new Set(yield* fs.readDirectory(paths.working));
    let name = `${REJECTED_PREFIX}${copy.revision}.json`;
    for (let n = 2; taken.has(name); n += 1) name = `${REJECTED_PREFIX}${copy.revision}-${n}.json`;
    yield* fs.rename(paths.displaced, path.join(paths.working, name));
  });

  // The panel and an edit open the same large draft many times. Keep just the last
  // validated copy. Always read the files again, even if size and mtime match.
  let lastRead:
    | {
        file: string;
        text: string;
        copy: StoredCopy;
        base: string;
        working?: { bytes: Uint8Array; absorbed: string };
      }
    | undefined;

  /** Puts the base files right, whatever state the working file is in. Nobody's edits are in them. */
  const restoreBase = (paths: Paths, copy: StoredCopy) =>
    Effect.forEach(
      [
        [
          paths.baseFeatures,
          lastRead?.copy === copy ? lastRead.base : render({ features: copy.baseFeatures }),
        ],
        [paths.variables, render({ variableTables: copy.variableTables })],
      ] as const,
      ([file, contents]) =>
        orNullIfMissing(fs.readFileString(file)).pipe(
          Effect.flatMap((text) =>
            text === contents ? Effect.void : writeAtomically(file, contents),
          ),
        ),
      { discard: true },
    ).pipe(Effect.ignore({ log: true }));

  /**
   * Moves a file to a place that must be free, and answers whether it was. A rename would drop what
   * someone has just saved there. Where a disk knows no links, a rename has to do, and does drop it.
   */
  const moveIfFree = (from: string, to: string) =>
    fs.link(from, to).pipe(
      Effect.andThen(fs.remove(from).pipe(Effect.ignore({ log: true }))),
      Effect.as(true),
      Effect.catch((error) =>
        error.reason._tag === "AlreadyExists"
          ? Effect.succeed(false)
          : Effect.as(fs.rename(from, to), true),
      ),
    );

  /**
   * Writes the working file from the copy. The old one is moved out first, not overwritten, which
   * catches a save that landed after we last looked. A file staged by `commit` means this revision's
   * write never finished, and only then is the old text expected. A repair must not leave one.
   */
  const writeFiles = Effect.fn("LocalCopies.writeFiles")(function* (
    paths: Paths,
    copy: StoredCopy,
    working = workingText(copy),
  ) {
    const unfinished = yield* orNullIfMissing(fs.readFileString(paths.staged)).pipe(
      Effect.map((staged) => staged === working),
      Effect.orElseSucceed(() => false),
    );
    /** The working file may still have the text from before `commit`. Once moved out, it is a new save. */
    let mayBeOld = unfinished;
    return yield* Effect.gen(function* () {
      yield* fs.makeDirectory(paths.working, { recursive: true });
      if (!unfinished) yield* writeAtomically(paths.repair, working);
      do {
        yield* settleDisplaced(paths, copy, mayBeOld);
        yield* orNullIfMissing(fs.rename(paths.workingFeatures, paths.displaced));
        yield* settleDisplaced(paths, copy, mayBeOld);
        // Before the new file is in place, so that no crash leaves a staged file beside it.
        if (mayBeOld) yield* fs.rename(paths.staged, paths.repair);
        mayBeOld = false;
      } while (!(yield* moveIfFree(paths.repair, paths.workingFeatures)));
      return inDraft(digest(working), yield* rejectedFiles(paths));
    }).pipe(
      // The copy itself is saved. The next open finds the file out of date and writes it again.
      Effect.catch((cause) =>
        Effect.logWarning("The CAD working files could not be written.", { cause }).pipe(
          Effect.as<FilesState>({
            problem:
              "The working files could not be written, so they may be out of date. Check for free disk space.",
            // After a failed repair the old text may be a save nobody has seen, so nothing may drop it.
            absorbed: mayBeOld ? copy.replacedText : null,
            hasRefusedEdits: false,
          }),
        ),
      ),
    );
  });

  const store = (paths: Paths, copy: StoredCopy) => {
    const text = JSON.stringify(copy);
    return writeAtomically(paths.stored, text).pipe(Effect.catch(storageFailed), Effect.as(text));
  };

  let lastList:
    | (Pick<StoredCopy, "baseFeatures" | "workingFeatures"> & {
        contentId: ReturnType<typeof versionOf>;
      })
    | undefined;

  /**
   * Makes `next` the thread's copy, then writes its files. Storing the copy is the step that counts:
   * the staged file and the version come before it, so neither is ever missing for a stored copy.
   */
  const saveVersion = Effect.fn("LocalCopies.saveVersion")(function* (
    paths: Paths,
    wanted: StoredCopy,
    author: CadDraftAuthor,
    { request, wentBack, joinsLast = false, documentStep }: About = {},
  ) {
    const { baseFeatures, variableChanges, partLooks = [] } = wanted;
    if (
      lastList?.baseFeatures !== baseFeatures ||
      lastList.workingFeatures !== wanted.workingFeatures
    ) {
      const workingFeatures = regainIds(baseFeatures, wanted.workingFeatures);
      lastList = {
        baseFeatures,
        workingFeatures,
        contentId: versionOf(baseFeatures, workingFeatures),
      };
    }
    const { workingFeatures } = lastList;
    const { wentBack: _over, ...rest } = wanted;
    const next = { ...rest, workingFeatures };
    const contentId = lastList.contentId(variableChanges, partLooks);
    const text = versionText(workingFeatures, variableChanges, partLooks);
    const fileId = next.document ? digest("tab " + text) : contentId;
    const file = path.join(paths.versions, `${fileId}.json`);
    // Written even when it exists: an equal version may have been saved while ids were missing.
    yield* writeAtomically(file, text).pipe(Effect.catch(storageFailed));
    const savedAt = DateTime.formatIso(yield* DateTime.now);
    const earlier = joinsLast ? next.history.slice(1) : next.history;
    const steps = stepsFrom(earlier[0], contentId, earlier);
    const before = requestsIn(next);
    const known = next.requests.find(({ messageId }) => messageId === request?.messageId);
    const made = request && {
      ...request,
      id: known?.id ?? Math.max(0, ...next.requests.map(({ id }) => id)) + 1,
    };
    // Undo and redo lead to a version that was there, with the work that it held. One from before
    // Weaver noted that holds nobody's: whoever is known by now came later.
    const again = earlier.find((version) => version.contentId === contentId);
    const held =
      wentBack?.requests ??
      (made ? [...new Set([...before, made.id])] : again ? (again.requests ?? []) : before);
    const noted: ReadonlyArray<typeof Request.Type> =
      known === undefined
        ? [...next.requests, ...(made ? [made] : [])]
        : next.requests.map((one) => (one === known && made ? { ...one, ...made } : one));
    const requests = noted
      .map((one) =>
        wentBack && before.includes(one.id) && !held.includes(one.id)
          ? { ...one, keptIn: wentBack.keptIn }
          : one,
      )
      .slice(-MAX_REQUESTS);
    const ids = new Set(requests.map(({ id }) => id));
    const isKnown = (id: number) => ids.has(id);
    const all = [
      {
        revision: next.revision,
        author,
        savedAt,
        contentId,
        ...(next.document && { fileId }),
        ...(documentStep && { documentStep }),
        ...steps,
        ...(variableChanges.length > 0 && { changesVariables: true as const }),
        // Said also when there are none, unlike in a version from before Weaver noted it.
        requests: held.filter(isKnown),
        ...(author === "agent" &&
          request?.before != null &&
          (next.history[0]?.revision === request.before ||
            next.history[0]?.answerBefore === request.before) && { answerBefore: request.before }),
      },
      ...earlier.map((version) =>
        version.requests?.every(isKnown) === false
          ? { ...version, requests: version.requests.filter(isKnown) }
          : version,
      ),
    ];
    // The oldest entry is the copy as synced or started, which undo must always be able to reach.
    const history =
      all.length > MAX_VERSIONS ? [...all.slice(0, MAX_VERSIONS - 1), ...all.slice(-1)] : all;
    const copy = {
      ...next,
      history,
      requests,
      ...(wentBack && { wentBack: { to: wentBack.to, keptIn: wentBack.keptIn } }),
    };
    return copy;
  });

  const readVersion = Effect.fn("LocalCopies.readVersion")(function* (
    threadId: ThreadId,
    contentId: string,
  ) {
    const text = yield* fs
      .readFileString(path.join(pathsOf(threadId).versions, `${contentId}.json`))
      .pipe(Effect.catch(storageFailed));
    const version = decodeVersion(text);
    if (Result.isFailure(version)) return yield* storageFailed(Cause.squash(version.failure));
    return "features" in version.success
      ? version.success
      : { features: version.success, variableChanges: [] };
  });

  const valuesAfterStep = (
    target: StoredTab,
    before: Pick<CadDraft, "variableChanges">,
    after: Pick<CadDraft, "variableChanges">,
  ) => {
    const key = ({ elementId, name }: CadDraft["variableChanges"][number]) =>
      JSON.stringify([elementId, name]);
    const values = new Map(target.variableChanges.map((one) => [key(one), one]));
    const was = new Map(before.variableChanges.map((one) => [key(one), one]));
    const next = new Map(after.variableChanges.map((one) => [key(one), one]));
    for (const row of new Set([...was.keys(), ...next.keys()])) {
      const value = next.get(row);
      if (sameJson(was.get(row), value)) continue;
      // A later change to the very same shared row cannot be undone out of order.
      if (!sameJson(values.get(row), was.get(row))) return null;
      if (value) values.set(row, value);
      else values.delete(row);
    }
    return variableChangesOn(target.variableStudios, [...values.values()]);
  };

  const commit = Effect.fn("LocalCopies.commit")(function* (
    paths: Paths,
    wanted: StoredCopy,
    author: CadDraftAuthor,
    about: About = {},
    record = true,
  ) {
    const next = yield* saveVersion(paths, wanted, author, about);
    let document = next.document;
    if (document && next.manifest) {
      const others: StoredTab[] = [];
      for (const other of document.others) {
        const tab = project(next, other);
        if (!tab) return yield* new CadRequestError({ reason: "draft-has-edits" });
        others.push(tab);
      }
      document = { ...document, others };
      const before = wanted.history[0];
      const after = next.history[0]!;
      if (record && before && before.contentId !== after.contentId) {
        const elementId = next.manifest.source.elementId;
        const last = document.undo[0];
        const joined = about.joinsLast && last?.elementId === elementId;
        const step = {
          elementId,
          before: joined ? last.before : versionFile(before),
          after: versionFile(after),
        };
        const rest = joined ? document.undo.slice(1) : document.undo;
        document = { ...document, undo: [step, ...rest].slice(0, MAX_VERSIONS), redo: [] };
      }
    }
    if (document && next.variableStudios.length) {
      const move = document.undo.find((step) => step.elementId === next.manifest?.source.elementId);
      const blocked =
        move &&
        move !== document.undo[0] &&
        (yield* Effect.gen(function* () {
          const before = yield* readVersion(paths.threadId, move.after);
          const after = yield* readVersion(paths.threadId, move.before);
          return valuesAfterStep(next, before, after) === null;
        }).pipe(Effect.orElseSucceed(() => true)));
      document = { ...document, undoPartBlocked: !!blocked };
    }
    const copy = { ...next, ...(document && { document }) };
    const working = workingText(copy);
    yield* writeAtomically(paths.staged, working).pipe(Effect.catch(storageFailed));
    const text = yield* store(paths, copy);
    const base =
      lastRead?.copy.baseFeatures === copy.baseFeatures
        ? lastRead.base
        : render({ features: copy.baseFeatures });
    lastRead = { file: paths.stored, text, copy, base };

    const listed = new Set<string>();
    for (const tab of [copy, ...(document?.others ?? [])])
      for (const version of tab.history) listed.add(`${versionFile(version)}.json`);
    if (document)
      for (const step of [...document.undo, ...document.redo]) {
        listed.add(`${step.before}.json`);
        listed.add(`${step.after}.json`);
      }
    yield* fs.readDirectory(paths.versions).pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => name.endsWith(".json") && !listed.has(name)),
          (name) => fs.remove(path.join(paths.versions, name)),
          { discard: true },
        ),
      ),
      Effect.ignore({ log: true }),
    );
    yield* restoreBase(paths, copy);
    const files = yield* writeFiles(paths, copy, working);
    if (lastRead?.copy === copy && !files.problem && files.absorbed)
      lastRead.working = { bytes: NodeBuffer.Buffer.from(working), absorbed: files.absorbed };
    return { ...copy, ...files };
  });

  const read = Effect.fn("LocalCopies.read")(function* (paths: Paths) {
    const text = yield* orNullIfMissing(fs.readFileString(paths.stored)).pipe(
      Effect.catch(storageFailed),
    );
    if (text === null) return null;
    if (lastRead?.file === paths.stored && lastRead.text === text) return lastRead.copy;
    const copy = decodeStoredCopy(text);
    if (Result.isSuccess(copy)) {
      lastRead = {
        file: paths.stored,
        text,
        copy: copy.success,
        base: render({ features: copy.success.baseFeatures }),
      };
      return copy.success;
    }
    yield* Effect.logError("The CAD local copy is damaged.", { cause: copy.failure });
    return yield* new DamagedCopyError();
  });

  /** Many tools empty a file before filling it, so one that does not parse gets a second look. */
  const readWorkingFile = Effect.fn("LocalCopies.readWorkingFile")(function* (
    paths: Paths,
    copy: StoredCopy,
  ) {
    const parsed = orNullIfMissing(fs.readFile(paths.workingFeatures)).pipe(
      Effect.map((bytes) => {
        if (!bytes) return null;
        const known = lastRead?.copy === copy ? lastRead.working : undefined;
        return known && NodeBuffer.Buffer.compare(known.bytes, bytes) === 0
          ? known.absorbed
          : parseWorkingFile(bytes);
      }),
    );
    const first = yield* parsed;
    if (first === null || typeof first === "string" || Result.isSuccess(first)) return first;
    yield* Effect.sleep("100 millis");
    return yield* parsed;
  });

  const latestWorking = Effect.fnUntraced(function* (paths: Paths, copy: StoredCopy) {
    const savedTime = fs.stat(paths.workingFeatures).pipe(
      Effect.map(({ mtime }) => Option.getOrNull(mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );
    let savedAt = yield* savedTime;
    let parsed = yield* readWorkingFile(paths, copy);
    // Saved once more meanwhile, so the text may be from either time.
    for (let looks = 0, now = yield* savedTime; now !== savedAt && looks < 3; looks += 1) {
      savedAt = now;
      parsed = yield* readWorkingFile(paths, copy);
      now = yield* savedTime;
    }
    return { parsed, savedAt };
  });

  /** Takes the working file's direct edits into the copy, or says why it cannot. */
  const reconcile = Effect.fn("LocalCopies.reconcile")(function* (
    threadId: ThreadId,
    paths: Paths,
    copy: StoredCopy,
  ): Effect.fn.Return<OpenCopy, PlatformError.PlatformError> {
    yield* restoreBase(paths, copy);
    const { parsed, savedAt } = yield* latestWorking(paths, copy);
    if (parsed === null) return { ...copy, ...(yield* writeFiles(paths, copy)) };
    if (typeof parsed === "string")
      return { ...copy, ...inDraft(parsed, yield* rejectedFiles(paths)) };

    const refuse = (problem: string): OpenCopy => ({
      ...copy,
      problem,
      absorbed: null,
      hasRefusedEdits: true,
    });
    if (Result.isFailure(parsed))
      return refuse(
        `working/${WORKING_FILE} is not valid ${parsed.failure.expected}, so its edits are not in the draft. ${parsed.failure.reason}`,
      );
    const { text, json } = parsed.success;
    const file = decodeWorkingFile(json);
    if (Result.isFailure(file))
      return refuse(
        `working/${WORKING_FILE} does not have the expected shape, so its edits are not in the draft. Keep "revision" as it was, add no other fields beside "features", and give every feature a featureId, featureType and name. ${file.failure.message}`,
      );
    if (file.success.revision !== copy.revision)
      return { ...copy, ...(yield* writeFiles(paths, copy)) };

    const { features } = file.success;
    if (sameJson(features, copy.workingFeatures)) {
      const absorbed = digest(text);
      if (lastRead?.copy === copy) lastRead.working = { bytes: parsed.success.bytes, absorbed };
      return { ...copy, ...inDraft(absorbed, yield* rejectedFiles(paths)) };
    }
    const listProblem = workingListProblem(copy.baseFeatures, features);
    if (listProblem !== null)
      return refuse(`The edits in working/${WORKING_FILE} are not in the draft. ${listProblem}`);

    // Rewriting the file with its new revision is what catches a second save made from the old one.
    const kept = new Set(features.map(({ featureId }) => featureId));
    const edited = {
      ...copy,
      workingFeatures: features,
      // A later feature with the id of one that is gone is another part.
      ...(copy.partLooks && {
        partLooks: copy.partLooks.filter(({ madeBy }) => kept.has(madeBy)),
      }),
      revision: copy.revision + 1,
      replacedText: digest(text),
    };
    const request = yield* options.beforeFilesEdit(
      threadId,
      copy,
      edited,
      savedAt ?? (yield* Clock.currentTimeMillis),
    );
    return yield* commit(paths, edited, "files", request ? { request } : {}).pipe(
      Effect.tap(() => options.afterFilesEdit(threadId)),
      Effect.orElseSucceed(() =>
        refuse(
          `The edits in working/${WORKING_FILE} could not be saved to the draft. Check for free disk space.`,
        ),
      ),
    );
  });

  /** The thread's copy, null when it has none. Fails when there is one that cannot be read. */
  const open = Effect.fn("LocalCopies.open")(function* (threadId: ThreadId) {
    const paths = pathsOf(threadId);
    const stored = yield* read(paths);
    if (stored === null) return null;
    return yield* reconcile(threadId, paths, stored).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The CAD working files could not be read.", { cause }).pipe(
          Effect.as<OpenCopy>({
            ...stored,
            problem: "The working files could not be read, so their edits are not in the draft.",
            absorbed: null,
            hasRefusedEdits: true,
          }),
        ),
      ),
    );
  }, Effect.uninterruptible);

  /**
   * Replaces the copy the caller opened and raises the revision. Once this succeeds the new copy
   * survives a crash; if it fails the old one is untouched. `previous` is null for a first copy or
   * one that could not be read. `history` says whether earlier versions still apply to it.
   */
  const saveAndOpen = Effect.fn("LocalCopies.save")(function* (
    threadId: ThreadId,
    previous: OpenCopy | null,
    next: NextCopy,
    {
      author,
      history,
      selecting,
      discardDocument,
      directList,
      ...about
    }: About & {
      author: CadDraftAuthor;
      history:
        | "continue"
        | "start over"
        | { versions: StoredCopy["history"]; document: Document | undefined };
      selecting?: StoredTab | null;
      discardDocument?: boolean;
      directList?: boolean;
    },
  ) {
    const paths = pathsOf(threadId);
    const replacing =
      previous !== null || (yield* fs.exists(paths.stored).pipe(Effect.catch(storageFailed)));
    const revision =
      previous !== null
        ? (typeof history === "string"
            ? previous.revision
            : (history.versions[0]?.revision ?? previous.revision)) + 1
        : replacing
          ? // Unreadable, so its revision is unknown. Seconds since 1970 are past any count of edits.
            Math.floor((yield* Clock.currentTimeMillis) / 1000)
          : 1;
    const inDraft = previous === null ? [] : requestsIn(previous);
    const place = placeOf(next.manifest);
    // From here on its history no longer says that it was started here.
    const known =
      previous === null
        ? []
        : place !== null && history !== "continue" && sameJson(place, placeOf(previous.manifest))
          ? landedAt(previous, place)
          : previous.requests;
    let document =
      previous && selecting !== undefined
        ? park(previous, selecting ?? undefined)
        : previous && sameJson(place, placeOf(previous.manifest))
          ? previous.document
          : undefined;
    // A verified merge or an explicit discard covers the whole revision.
    if (discardDocument) document = undefined;
    if (document && history === "start over" && selecting === undefined) {
      // No undo may reinstate a pre-sync feature or table in a newer base.
      const keep = (step: Step) => step.elementId !== place?.elementId;
      document = {
        others: document.others,
        undo: document.undo.filter(keep),
        redo: document.redo.filter(keep),
      };
    }
    if (typeof history !== "string") document = history.document;
    const placementSince =
      selecting !== undefined
        ? selecting?.placementSince
        : history === "start over"
          ? undefined
          : (previous?.placementSince ??
            (history === "continue" ? undefined : previous?.history.at(-1)?.revision));
    const unchangedList =
      previous?.directList &&
      previous.manifest === next.manifest &&
      previous.baseFeatures === next.baseFeatures;
    const copy: StoredCopy = {
      ...((directList || unchangedList) && { directList: true as const }),
      ...(placementSince !== undefined && { placementSince }),
      ...(document && { document }),
      manifest: next.manifest,
      baseFeatures: next.baseFeatures,
      workingFeatures: next.workingFeatures,
      variableTables: next.variableTables,
      variableStudios: next.variableStudios,
      variableChanges: next.variableChanges,
      ...(next.partLooks && next.partLooks.length > 0 && { partLooks: next.partLooks }),
      tablesRead: next.tablesRead,
      faceMakersKnown: next.faceMakersKnown,
      history:
        selecting !== undefined
          ? (selecting?.history ?? [])
          : history === "continue"
            ? (previous?.history ?? [])
            : history === "start over"
              ? []
              : history.versions,
      // Work that was in the draft when it started over was not taken out by going back, but merged or
      // dropped, also if it had been taken out and brought back before.
      requests:
        selecting !== undefined
          ? (selecting?.requests ?? [])
          : known.map(({ keptIn, ...one }) =>
              keptIn === undefined || (history === "start over" && inDraft.includes(one.id))
                ? one
                : { ...one, keptIn },
            ),
      revision,
      replacedText: previous?.absorbed ?? null,
    };
    if (selecting?.wentBack)
      about = { ...about, wentBack: { ...selecting.wentBack, requests: requestsIn(selecting) } };
    return yield* commit(paths, copy, author, about, selecting === undefined);
  }, Effect.uninterruptible);

  const save = (...input: Parameters<typeof saveAndOpen>) =>
    saveAndOpen(...input).pipe(Effect.map(({ revision }) => revision));

  /**
   * Records that `source` has this revision of a part that was started here. The draft stays as it is. Does
   * nothing if the copy is of another part by now, or if there is nothing to record.
   */
  const noteLanding = Effect.fn("LocalCopies.noteLanding")(function* (
    threadId: ThreadId,
    source: CadManifest["source"],
    revision: number,
  ) {
    const paths = pathsOf(threadId);
    const stored = yield* read(paths);
    const place = stored && placeOf(stored.manifest);
    if (!place || !sameJson(place, placeOf({ source }))) return;
    // The first version of a part is always in its history. The one that was merged may not be any more.
    if (revision < (stored.history.at(-1)?.revision ?? Infinity)) return;
    const requests = landedAt(stored, place);
    if (!sameJson(requests, stored.requests)) yield* store(paths, { ...stored, requests });
  }, Effect.uninterruptible);

  /** Records what was found out about the copy since it was saved. The draft and its revision stay as they are. */
  const touch = Effect.fn("LocalCopies.touch")(function* (
    threadId: ThreadId,
    {
      faceMakersKnown,
      usedBy,
      ...known
    }: Partial<Pick<CadManifest, "syncedAt" | "mainAt" | "tabVersion">> & {
      readonly faceMakersKnown?: true;
      readonly usedBy?: (id: CadDraft["variableStudios"][number]["elementId"]) => {
        readonly usedBy?: readonly string[];
      };
    },
  ) {
    const paths = pathsOf(threadId);
    const stored = yield* read(paths).pipe(
      Effect.catchTags({
        DamagedCopyError: () => Effect.fail(new CadRequestError({ reason: "storage-failed" })),
      }),
    );
    if (stored?.manifest)
      yield* store(paths, {
        ...stored,
        ...(faceMakersKnown && { faceMakersKnown }),
        ...(usedBy && {
          variableStudios: stored.variableStudios.map((table) => ({
            ...table,
            ...usedBy(table.elementId),
          })),
        }),
        manifest: { ...stored.manifest, ...known },
      });
  }, Effect.uninterruptible);

  /** Move one edit, leaving the selected part and unrelated table rows alone. */
  const step = Effect.fn("LocalCopies.step")(function* (
    threadId: ThreadId,
    current: OpenCopy,
    way: "undo" | "redo" | "undo-part",
  ) {
    const { document, manifest } = current;
    const invalid = new CadRequestError({ reason: "draft-changed" });
    if (!document || !manifest || current.problem !== null) return yield* invalid;
    const redo = way === "redo";
    const from = redo ? document.redo : document.undo;
    const selected = manifest.source.elementId;
    const move = from.find(({ elementId }) => way !== "undo-part" || elementId === selected);
    if (!move) return yield* invalid;
    const isHere = move.elementId === selected;
    const target = isHere
      ? current
      : document.others.find((tab) => tab.manifest?.source.elementId === move.elementId);
    if (!target) return yield* invalid;
    const before = yield* readVersion(threadId, redo ? move.before : move.after);
    const after = yield* readVersion(threadId, redo ? move.after : move.before);
    const variableChanges = valuesAfterStep(target, before, after);
    if (!variableChanges) return yield* invalid;
    const revision = current.revision + 1;
    const changed = {
      ...target,
      revision,
      variableChanges,
      workingFeatures: regainIds(target.baseFeatures, after.features),
      partLooks: after.partLooks ?? [],
    };
    const paths = pathsOf(threadId);
    const others: StoredTab[] = [];
    for (const tab of document.others) {
      if (tab === target) {
        const {
          document: _doc,
          replacedText: _old,
          ...updated
        } = yield* saveVersion(
          paths,
          {
            ...changed,
            document,
            replacedText: null,
          },
          "user",
          { documentStep: redo ? "redo" : "undo" },
        );
        others.push(updated);
      } else {
        const projected = project(changed, tab);
        if (!projected) return yield* invalid;
        others.push(projected);
      }
    }
    const remaining = from.filter((one) => one !== move);
    const active = isHere ? changed : project(changed, current);
    if (!active) return yield* invalid;
    const { absorbed, problem: _problem, hasRefusedEdits: _failed, ...opened } = current;
    yield* commit(
      paths,
      {
        ...opened,
        workingFeatures: active.workingFeatures,
        partLooks: active.partLooks ?? [],
        variableChanges: active.variableChanges,
        replacedText: absorbed,
        revision,
        document: {
          others,
          undo: redo ? [move, ...document.undo] : remaining,
          redo: redo ? remaining : [move, ...document.redo],
        },
      },
      "user",
      { documentStep: !isHere ? "projection" : redo ? "redo" : "undo" },
      false,
    );
    return revision;
  }, Effect.uninterruptible);

  /**
   * Stage versions on the new base before saving the copy. Fresh revision numbers keep cached
   * versions of the old base out of undo. Only save publishes the new history, in one step.
   */
  const stageHistory = Effect.fn("LocalCopies.stageHistory")(function* (
    threadId: ThreadId,
    previous: StoredTab & Pick<OpenCopy, "document">,
    next: Edits & Pick<NextCopy, "baseFeatures">,
    restart: boolean | { readonly after: number },
    move: (edits: Edits) => Effect.Effect<Edits, CadRequestError>,
    accepted: Edits["variableChanges"],
    parked: boolean,
  ) {
    const history: Array<typeof StoredVersion.Type> = [];
    const known = new Map<
      string,
      { contentId: string; fileId: string; changesVariables: boolean }
    >();
    // A parked tab's last authored version can predate shared edits projected into it.
    const current = parked && !restart ? undefined : previous.history[0];
    // Document steps can still refer to a file that has fallen out of the tab's own history.
    const stage = Effect.fnUntraced(function* (id: string, baseline = false) {
      const saved = known.get(id);
      if (saved) return saved;
      const old = yield* readVersion(threadId, id);
      const edits = baseline
        ? { workingFeatures: next.baseFeatures, variableChanges: [], partLooks: [] }
        : current && id === versionFile(current)
          ? next
          : yield* move({
              ...old,
              variableChanges: old.variableChanges.filter(
                (row) =>
                  !accepted.some((one) => one.elementId === row.elementId && one.name === row.name),
              ),
              workingFeatures: regainIds(previous.baseFeatures, old.features),
            });
      const { variableChanges, partLooks = [] } = edits;
      const features = regainIds(next.baseFeatures, edits.workingFeatures);
      const contentId = contentIdOf(next.baseFeatures, features, variableChanges, partLooks);
      const text = versionText(features, variableChanges, partLooks);
      const fileId = previous.document ? digest("tab " + text) : contentId;
      const file = path.join(pathsOf(threadId).versions, `${fileId}.json`);
      yield* writeAtomically(file, text).pipe(Effect.catch(storageFailed));
      const moved = { contentId, fileId, changesVariables: variableChanges.length > 0 };
      if (!baseline) known.set(id, moved);
      return moved;
    });
    // Keep a clean baseline for undo and the live draft with its request ids.
    const versions =
      restart === true
        ? previous.history.filter((_, i, all) => i === 0 || i === all.length - 1)
        : previous.history;
    // The merge replaces all edits through the click. Keep a clean undo target even
    // when the version at the click was coalesced into a later edit or expired.
    const toMove =
      typeof restart === "boolean"
        ? versions
        : [...versions.filter((one) => one.revision > restart.after), versions.at(-1)!];
    for (const version of toMove.toReversed()) {
      const { changesVariables: _before, fileId: _old, ...summary } = version;
      // A tab may have inherited an edit in its very first version. A restart
      // replaces that baseline too, even if its old row no longer exists.
      const baseline =
        restart !== false && history.length === 0 && (restart !== true || version !== current);
      const moved = yield* stage(versionFile(version), baseline);
      history.unshift({
        ...summary,
        revision: previous.revision + history.length + 1,
        contentId: moved.contentId,
        ...(previous.document && { fileId: moved.fileId }),
        ...(moved.changesVariables && { changesVariables: true as const }),
        ...stepsFrom(history[0], moved.contentId, history),
      });
    }
    const remap = Effect.fnUntraced(function* (steps: readonly Step[]) {
      const result: Step[] = [];
      for (const step of steps) {
        if (step.elementId !== previous.manifest?.source.elementId) result.push(step);
        else if (!restart) {
          const before = (yield* stage(step.before)).fileId;
          const after = (yield* stage(step.after)).fileId;
          if (before !== after) result.push({ ...step, before, after });
        }
      }
      return result;
    });
    const document = previous.document && {
      others: previous.document.others,
      undo: yield* remap(previous.document.undo),
      redo: yield* remap(previous.document.redo),
    };
    return { versions: history, document };
  });

  const rebaseHistory = Effect.fn("LocalCopies.rebaseHistory")(function* (
    threadId: ThreadId,
    previous: OpenCopy,
    next: Edits & Pick<NextCopy, "baseFeatures">,
    restart: boolean | { readonly after: number },
    move: (edits: Edits) => Effect.Effect<Edits, CadRequestError>,
    parked: readonly StoredTab[] = [],
    accepted: Edits["variableChanges"] = [],
  ) {
    let { document, revision } = previous;
    for (const tab of parked) {
      if (!document) return yield* new CadRequestError({ reason: "draft-changed" });
      const staged = yield* stageHistory(
        threadId,
        { ...tab, document, revision },
        tab,
        restart,
        (edits) => {
          const variableChanges = variableChangesOn(tab.variableStudios, edits.variableChanges);
          return variableChanges
            ? Effect.succeed({ ...edits, variableChanges })
            : Effect.fail(new CadRequestError({ reason: "draft-has-edits" }));
        },
        accepted,
        true,
      );
      revision += staged.versions.length;
      document = {
        ...staged.document!,
        others: document.others.map((other) =>
          other.manifest?.source.elementId === tab.manifest?.source.elementId
            ? {
                ...tab,
                revision,
                history: staged.versions,
                placementSince: tab.placementSince ?? tab.history.at(-1)?.revision ?? tab.revision,
              }
            : other,
        ),
      };
    }
    return yield* stageHistory(
      threadId,
      { ...previous, revision, ...(document && { document }) },
      next,
      restart,
      move,
      accepted,
      false,
    );
  });

  /** Replay post-click edits in document order. A projected shared row is not a second edit.
   * All files are staged before the single commit that makes the new document visible. */
  const saveSentDocument = Effect.fn("LocalCopies.saveSentDocument")(function* (
    threadId: ThreadId,
    previous: OpenCopy,
    after: number,
    beforeCommit: Effect.Effect<void, CadLocalError>,
    tabs: readonly {
      before: StoredTab;
      next: NextCopy;
      move: (old: Edits) => Effect.Effect<Edits, CadRequestError>;
    }[],
  ) {
    const paths = pathsOf(threadId);
    const invalid = new CadRequestError({ reason: "draft-changed" });
    const document: Document = { others: [], undo: [], redo: [] };
    let revision = previous.revision + 1;
    const staged: StoredTab[] = [];
    const record = Effect.fnUntraced(function* (
      tab: StoredTab,
      version: typeof StoredVersion.Type,
    ) {
      const {
        document: _doc,
        replacedText: _old,
        ...saved
      } = yield* saveVersion(
        paths,
        { ...tab, document, replacedText: null, revision },
        version.author,
        { documentStep: version.documentStep },
      );
      const [head, ...rest] = saved.history;
      return {
        ...saved,
        history: [
          { ...head!, savedAt: version.savedAt, requests: version.requests ?? [] },
          ...rest,
        ],
      };
    });
    for (const { before, next } of tabs) {
      if (!before.history.length || !next.manifest) return yield* invalid;
      staged.push(
        yield* record(
          {
            ...next,
            revision,
            history: [],
            workingFeatures: next.baseFeatures,
            variableChanges: [],
            partLooks: [],
            placementSince: before.placementSince ?? before.history.at(-1)!.revision,
            requests: landedAt(before, next.manifest.source),
          },
          before.history.at(-1)!,
        ),
      );
    }
    const events = tabs
      .flatMap(({ before }, index) =>
        before.history
          .filter((one) => one.revision > after && one.documentStep !== "projection")
          .map((version) => ({ index, version })),
      )
      .sort((a, b) => a.version.revision - b.version.revision);
    const undo: Step[] = [];
    const redo: Step[] = [];
    // Redoing an undo of a sent change returns to the new base, below the undo boundary.
    const sentSteps = new Set<Step>();
    const stamp = Effect.fnUntraced(function* (tab: StoredTab) {
      const text = versionText(tab.workingFeatures, tab.variableChanges, tab.partLooks ?? []);
      const id = digest("tab " + text);
      yield* writeAtomically(path.join(paths.versions, `${id}.json`), text).pipe(
        Effect.catch(storageFailed),
      );
      return id;
    });
    for (const { index, version } of events) {
      const { before, move } = tabs[index]!;
      const old = yield* readVersion(threadId, versionFile(version));
      const edits = yield* move({
        ...old,
        workingFeatures: regainIds(before.baseFeatures, old.features),
      });
      const tab = staged[index]!;
      revision++;
      const saved = yield* record({ ...tab, ...edits, partLooks: edits.partLooks ?? [] }, version);
      const from = yield* stamp(tab);
      const to = versionFile(saved.history[0]!);
      if (from !== to) {
        const elementId = tab.manifest!.source.elementId;
        if (version.documentStep === "undo") {
          const at = undo.findIndex((step) => step.elementId === elementId);
          if (at >= 0) undo.splice(at, 1);
          const step = { elementId, before: to, after: from };
          if (at < 0) sentSteps.add(step);
          redo.unshift(step);
        } else {
          const step = version.documentStep === "redo" ? redo.shift() : undefined;
          if (version.documentStep !== "redo") redo.length = 0;
          if (!step || !sentSteps.has(step)) undo.unshift({ elementId, before: from, after: to });
        }
      }
      staged[index] = saved;
      for (const [at, other] of staged.entries()) {
        if (at === index) continue;
        const projected = project(saved, other);
        if (!projected) return yield* invalid;
        staged[at] = projected;
      }
    }
    // A truncated or coalesced history cannot authorize losing a live change.
    for (const [index, { next }] of tabs.entries()) {
      const kept = staged[index]!;
      if (
        isEdited(kept.workingFeatures, next.workingFeatures) ||
        !sameJson(kept.variableChanges, next.variableChanges) ||
        !sameJson(kept.partLooks ?? [], next.partLooks ?? [])
      )
        return yield* invalid;
    }
    yield* beforeCommit;
    const [active, ...others] = staged;
    revision++;
    yield* commit(
      paths,
      {
        ...active!,
        revision,
        replacedText: previous.absorbed,
        document: { others, undo: undo.slice(0, MAX_VERSIONS), redo: redo.slice(0, MAX_VERSIONS) },
      },
      "user",
      {},
      false,
    );
    return (prior: number) =>
      prior === previous.revision
        ? revision
        : previous.revision + 1 + events.filter(({ version }) => version.revision <= prior).length;
  }, Effect.uninterruptible);

  // The saved list omits malformed rows. Only a check of the original answer can
  // qualify it for automatic selection. Keep one result per tab, outside any draft.
  const tableCheck = (
    { documentId, workspaceId, elementId, microversionId }: CadPartStudioRef,
    accountId: CadManifest["accountId"],
    tables: CadDraft["variableTables"],
  ) => {
    const tab = digest(JSON.stringify([accountId, documentId, workspaceId, elementId]));
    const file = path.join(config.stateDir, "cad", "table-checks", tab);
    const check = digest(JSON.stringify([OnshapeApiVersion.literal, microversionId, tables]));
    return {
      matches: fs.readFileString(file).pipe(
        Effect.map((saved) => saved === check),
        Effect.orElseSucceed(() => false),
      ),
      save: writeAtomically(file, check).pipe(Effect.ignore),
    };
  };

  /** Named by all that decides what is in it: a microversion is of the document, with every tab. */
  const sketchTextFile = (threadId: ThreadId, { elementId, microversionId }: SketchTextOf) =>
    path.join(
      path.dirname(pathsOf(threadId).stored),
      `sketch-text-${elementId}-${microversionId}.json`,
    );

  /** Hidden previews still depend on the exact sketch text of their own saved base. */
  const saveSketchText = Effect.fn("LocalCopies.saveSketchText")(function* (
    threadId: ThreadId,
    source: SketchTextOf,
    bytes: Uint8Array,
  ) {
    const file = sketchTextFile(threadId, source);
    const folder = path.dirname(file);
    yield* fs.writeFile(`${file}.new`, bytes);
    yield* fs.rename(`${file}.new`, file);
    const copy = yield* read(pathsOf(threadId));
    const keep = new Set([path.basename(file)]);
    for (const tab of copy?.document?.others ?? [])
      if (tab.manifest) keep.add(path.basename(sketchTextFile(threadId, tab.manifest.source)));
    for (const name of yield* fs.readDirectory(folder))
      if (name.startsWith("sketch-text-") && !keep.has(name))
        yield* fs.remove(path.join(folder, name));
  });

  /** Null when there is none for this version. */
  const sketchTextPath = Effect.fn("LocalCopies.sketchTextPath")(function* (
    threadId: ThreadId,
    source: SketchTextOf,
  ) {
    const file = sketchTextFile(threadId, source);
    return (yield* fs.exists(file)) ? file : null;
  });

  return {
    // A size picture needs only an unchanged snapshot. Never trust timestamps or a
    // revision alone: an agent can replace the working file without telling the server.
    isCurrentSize: Effect.fn("LocalCopies.isCurrentSize")(
      function* (threadId: ThreadId, draft: CadDraft) {
        const paths = pathsOf(threadId);
        const saved = lastRead;
        if (
          !saved?.working ||
          saved.file !== paths.stored ||
          saved.copy.revision !== draft.revision ||
          saved.copy.manifest !== draft.manifest ||
          saved.copy.baseFeatures !== draft.baseFeatures ||
          saved.copy.workingFeatures !== draft.workingFeatures ||
          saved.copy.variableStudios !== draft.variableStudios ||
          saved.copy.variableChanges !== draft.variableChanges ||
          saved.copy.variableTables !== draft.variableTables
        )
          return false;
        if ((yield* fs.readFileString(paths.stored)) !== saved.text) return false;
        const { parsed } = yield* latestWorking(paths, saved.copy);
        return lastRead === saved && parsed === saved.working.absorbed;
      },
      Effect.orElseSucceed(() => false),
    ),
    /** How large the thread's copy is, or null without one. Does not open it, so also while somebody edits it. */
    sizeOf: (threadId: ThreadId) =>
      fs.stat(pathsOf(threadId).stored).pipe(
        Effect.map(({ size }) => Number(size)),
        Effect.orElseSucceed(() => null),
      ),
    /** Never reconcile another chat's working files while looking for a synced base. */
    stored: (threadId: ThreadId) => read(pathsOf(threadId)),
    open,
    readVersion,
    rebaseHistory,
    saveSentDocument,
    step,
    saveSketchText,
    sketchTextPath,
    tableCheck,
    save,
    saveAndOpen,
    touch,
    noteLanding,
    workingDirectory: (threadId: ThreadId) => pathsOf(threadId).working,
    /** Beside the copy, not in it, so that replacing a copy leaves the milestones alone. */
    milestonesDirectory: (threadId: ThreadId) => pathsOf(threadId).milestones,
    requestsDirectory: (threadId: ThreadId) => pathsOf(threadId).requests,
  };
});
export type LocalCopies = Effect.Success<ReturnType<typeof make>>;
