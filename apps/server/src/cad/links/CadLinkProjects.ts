import {
  type CadError,
  type CadOpenLinkInput,
  CadRequestError,
  CommandId,
  type OnshapeDocumentId,
  OnshapeWrongAccountError,
  ProjectId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import * as CadPartAndRobot from "../assembly/CadPartAndRobot.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { linkOf, nameOf, parseLink } from "./CadLinks.ts";

/** The project a pasted link becomes. Only a paste or click of the user may ask. */
export class CadLinkProjects extends Context.Service<
  CadLinkProjects,
  {
    /**
     * Opens the link in the thread as the panel does, and then gives the project of its document: the one that
     * an earlier link has made, or a new one in Weaver's own folder. Nothing of a project is there before the
     * link is open, so whatever goes wrong until then leaves none behind.
     */
    readonly open: (
      input: CadOpenLinkInput,
    ) => Effect.Effect<{ readonly projectId: ProjectId }, CadError>;
  }
>()("t3/cad/links/CadLinkProjects") {}

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

/** The project that the links of one document lead to. */
const Note = Schema.fromJsonString(
  Schema.Struct({ formatVersion: Schema.Literal(1), projectId: ProjectId }),
);
const decodeNote = Schema.decodeUnknownEffect(Note);
const encodeNote = Schema.encodeEffect(Note);

const make = Effect.gen(function* () {
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const mirror = yield* CadMirror.CadMirror;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const documentLock = yield* KeyedLock.make<OnshapeDocumentId>();

  /** The project that a link of this document has made, null when it is gone. */
  const knownProject = Effect.fnUntraced(function* (note: string) {
    if (!(yield* fs.exists(note))) return null;
    const { projectId } = yield* fs.readFileString(note).pipe(Effect.flatMap(decodeNote));
    const project = Option.getOrNull(yield* projects.getById(projectId));
    if (project === null) return null;
    const { workspaceRoot } = project;
    // Its chats are still there, so somebody who has only tidied up gets the folder back, empty.
    if (path.dirname(workspaceRoot) === folders.namedProjectsRoot)
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
    // Whoever opens its document again wants it back, with its chats.
    if (project.archivedAt != null) {
      const commandId = CommandId.make(`cad-link:${yield* random.uuidV4()}`);
      yield* projects.update({ commandId, projectId, archived: false });
    }
    return projectId;
  });
  const projectFor = Effect.fn("CadLinkProjects.projectFor")(
    function* (documentId: OnshapeDocumentId, name: string) {
      const note = path.join(stateDir, "cad-projects", `${documentId}.json`);
      const known = yield* knownProject(note).pipe(
        // One that cannot be read must not keep the document closed for good.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.logWarning("Could not read which project a CAD document has.", { cause }).pipe(
              Effect.as(null),
            ),
        }),
      );
      if (known !== null) return known;
      const projectId = ProjectId.make(yield* random.uuidV4());
      // Before the project, so that no crash or full disk can leave one that no later link finds. A note of a
      // project that was never made is as good as none.
      yield* encodeNote({ formatVersion: 1, projectId }).pipe(
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath: note, contents })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      // Whole or not at all. Until here, whoever cancels leaves nothing but a note that means nothing.
      yield* Effect.uninterruptible(folders.createNamedProject({ name, projectId }));
      return projectId;
    },
    Effect.catch((cause) =>
      Effect.logError("Could not make a project for a CAD document.", { cause }).pipe(
        Effect.andThen(Effect.fail(refuse("project-failed"))),
      ),
    ),
    (effect, documentId) => documentLock.withLock(documentId, effect),
  );

  const openOnce = Effect.fnUntraced(function* ({ threadId, url, name }: CadOpenLinkInput) {
    const { documentId, workspaceId, versionId, microversionId, elementId } = yield* parseLink(url);
    if (versionId !== undefined || microversionId !== undefined)
      return yield* refuse("saved-version");
    if (workspaceId === undefined || elementId === undefined) return yield* refuse("no-tab");
    const expected = yield* OnshapeBridge.signedInAccount(bridge);
    const input = { threadId, url: linkOf(documentId, workspaceId, elementId) };
    const tabName = yield* together.openRobot(input).pipe(
      Effect.andThen(assemblies.read({ threadId })),
      Effect.map(({ assembly }) => assembly.name),
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "not-an-assembly",
        () =>
          together.openPart(input).pipe(
            Effect.andThen(mirror.readDraft({ threadId })),
            Effect.map(({ manifest }) => manifest?.name ?? ""),
          ),
      ),
    );
    // What an assembly can do without is read last, and may be missing because the user signed out or switched
    // accounts meanwhile. Then its shapes would not come either.
    const actual = yield* OnshapeBridge.signedInAccount(bridge);
    if (actual !== expected) return yield* new OnshapeWrongAccountError({ expected, actual });
    const title = nameOf(name ?? "") ?? nameOf(tabName) ?? "Onshape project";
    return { projectId: yield* projectFor(documentId, title) };
  });

  const open: CadLinkProjects["Service"]["open"] = Effect.fn("CadLinkProjects.open")((input) =>
    openOnce(input).pipe(
      // There is no project yet, so the link opens as well for whoever is signed in by now.
      Effect.retry({ times: 1, while: ({ _tag }) => _tag === "OnshapeWrongAccountError" }),
    ),
  );

  return CadLinkProjects.of({ open });
});

export const layer = Layer.effect(CadLinkProjects, make);
