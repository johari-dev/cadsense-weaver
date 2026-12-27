import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { CadError, type CadLocalStop, type CadRequestError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { CadServerLostError } from "../store/downloadModel";
import { isCadViewerError } from "../viewer/cadViewerTypes";
import { cadPanelSlots } from "./slots";

const isCadError = Schema.is(CadError);
const isServerLost = Schema.is(CadServerLostError);

function requestErrorText(reason: CadRequestError["reason"], resolve: MessageResolver): string {
  switch (reason) {
    case "not-a-document":
      return resolve(
        msg(
          "This is not the link of an Onshape document. Copy the address of a Part Studio or an assembly.",
        ),
      );
    case "company-address":
      return resolve(
        msg(
          "Weaver can only open links that begin with cad.onshape.com, not a company's own address.",
        ),
      );
    case "no-access":
      return resolve(
        msg(
          "Your Onshape account can't open this link. Ask the owner to share the document with you, or sign in with the account that has it. It may also have been deleted.",
        ),
      );
    case "saved-version":
      return resolve(
        msg(
          "This link is of a saved version. In Onshape, go back to the workspace and copy that link.",
        ),
      );
    case "no-tab":
      return resolve(
        msg(
          "This link is of a whole document. In Onshape, open the Part Studio or assembly you want and copy that link.",
        ),
      );
    case "no-cad":
      return resolve(msg("This link leads to no Part Studio and no assembly."));
    case "not-a-part-studio":
      return resolve(msg("This link does not open an Onshape Part Studio."));
    case "not-an-assembly":
      return resolve(msg("This link does not open an Onshape assembly."));
    case "no-part-studio":
      return resolve(
        msg(
          "The assembly's document has no Part Studio, and parts go to Onshape through one. Add an empty one to it in Onshape, then click Send again.",
        ),
      );
    case "no-assembly":
      return resolve(msg("Open an assembly in this thread first."));
    case "places-changed":
      return resolve(msg("The new parts changed a moment ago. Look at them and try again."));
    case "unknown-placed-part":
      return resolve(msg("This new part is gone. It was taken back, or it is in Onshape by now."));
    case "not-placeable":
      return resolve(msg("This part cannot be placed there."));
    // The panel says why before it asks, so this comes only when something has changed since.
    case "not-holdable":
      return resolve(msg("That part cannot hold a new one."));
    case "placed-part-gone":
      return resolve(
        msg(
          "Your part no longer makes one of the new parts in the assembly. Take that one back, or undo the change.",
        ),
      );
    case "no-version":
      return resolve(
        msg(
          "This document has no version yet, so the part could still change. Whoever owns it can make one in Onshape.",
        ),
      );
    case "versions-on-branches":
      return resolve(
        msg(
          "This document has versions on several branches. In Onshape, open the version you want and copy that link.",
        ),
      );
    case "tab-not-in-version":
      return resolve(
        msg(
          "This tab is newer than the document's last version. Whoever owns it can make a new one in Onshape.",
        ),
      );
    case "has-configurations":
      return resolve(msg("Weaver cannot place a part with configurations yet."));
    case "of-this-document":
      return resolve(
        msg(
          "This part is in the assembly's own document. Open it in Weaver, then place it from there.",
        ),
      );
    case "no-such-part":
      return resolve(msg("This link leads to no solid part."));
    case "no-shape":
      return resolve(
        msg("Onshape lists this part and gave no shape for it. Trying again later can help."),
      );
    case "too-many-parts":
      return resolve(msg("Too many parts are loaded already. Remove some first."));
    case "assembly-elsewhere":
      return resolve(
        msg(
          "Your part and the assembly must be in the same Onshape document and the same workspace. Then Weaver can send them together.",
        ),
      );
    case "no-local-copy":
      return resolve(msg("Open a Part Studio in this thread first."));
    case "not-in-onshape":
      return resolve(msg("This part is only on this computer. It is not in Onshape yet."));
    case "already-in-onshape":
      return resolve(msg("This part already belongs to a Part Studio in Onshape."));
    case "has-a-cad":
      return resolve(msg("This chat has a CAD by now, which stays. The link was not opened."));
    case "shared-table-changed":
    case "draft-has-edits":
      return resolve(msg("The draft has changes that this would drop."));
    case "draft-changed":
      return resolve(msg("The draft changed a moment ago. Check the changes and try again."));
    case "unknown-feature":
      return resolve(msg("This edit is for a feature the draft no longer has."));
    case "invalid-edit":
      return resolve(msg("This edit does not fit the draft's features."));
    case "reordered":
      return resolve(
        msg(
          "The draft moves a feature, which Weaver cannot send. Move it back, or delete it and add a new one.",
        ),
      );
    case "unknown-version":
      return resolve(msg("That version of the draft is no longer available."));
    case "unknown-milestone":
      return resolve(msg("This milestone could not be found."));
    case "milestone-of-older-base":
      return resolve(
        msg(
          "The Part Studio was synced or opened again since this milestone. Going back to it would undo what changed in Onshape.",
        ),
      );
    case "main-keeps-changing":
      return resolve(msg("The Part Studio kept changing while Weaver read it. Try again."));
    case "storage-failed":
      return resolve(msg("Weaver could not read or save the local copy on this computer."));
    case "project-failed":
      return resolve(
        msg("The link opens, but Weaver could not make a project for it on this computer."),
      );
    case "no-model":
      return resolve(msg("This model is not ready to view."));
    case "nothing-to-apply":
      return resolve(msg("The draft has no changes to send."));
    case "batch-in-progress":
      return resolve(msg("Merge or discard the changes you already sent first."));
    case "batch-not-ready":
      return resolve(msg("These changes have moved on, so this can no longer be done."));
    case "batch-changed":
      return resolve(
        msg("These changes have moved on since you last saw them. Look again before you decide."),
      );
    case "draft-of-other-app":
      return resolve(
        msg(
          "Another version of Weaver read this Part Studio. It has changed in Onshape since, or this version reads it differently. Save a milestone to keep your changes to look at, then sync.",
        ),
      );
    case "batch-of-other-app":
      return resolve(
        msg(
          "Another version of Weaver sent these changes, and Onshape has changed since. Discard them, then send again.",
        ),
      );
    case "already-merged":
      return resolve(msg("These changes were already merged. Sync before you send again."));
    case "edited-since-merge":
      return resolve(
        msg(
          "Your earlier changes were already merged. Syncing drops any edits you made after them.",
        ),
      );
  }
}

function cadErrorText(error: CadError, resolve: MessageResolver): string {
  switch (error._tag) {
    case "CadRequestError":
      return requestErrorText(error.reason, resolve);
    case "CadTargetNotEmptyError":
      return resolve(
        msg`That Part Studio is not empty. It already has ${plural(
          { count: error.featureCount },
          {
            one: part`${{ count: error.featureCount }} feature`,
            other: part`${{ count: error.featureCount }} features`,
          },
        )}. Nothing was sent, and your part is safe here.`,
      );
    case "CadNotAvailableError":
      return resolve(msg("This version of the app cannot do this yet."));
    case "OnshapeSignedOutError":
      return resolve(msg("You are signed out of Onshape. Sign in to continue."));
    case "OnshapeWrongAccountError":
      return resolve(
        msg("This Part Studio was opened with another Onshape account. Sign in with that one."),
      );
    case "OnshapeBlockedError":
      if (error.reason === "limited" && error.retryAfterSeconds !== undefined) {
        return resolve(
          msg`Onshape is limiting requests. Try again in ${{ minutes: Math.max(1, Math.ceil(error.retryAfterSeconds / 60)) }} min.`,
        );
      }
      return `${resolve(
        error.reason === "blocked"
          ? msg("Onshape blocked Weaver's request.")
          : msg("Onshape is not taking more requests right now."),
      )} ${resolve(
        // Opening it anywhere but in the desktop app does not let Weaver send requests again.
        cadPanelSlots.signIn === null
          ? msg("Open Onshape from Weaver's desktop app, then try again.")
          : msg("Open Onshape, then try again."),
      )}`;
    case "OnshapeVersionMismatchError":
      return resolve(
        msg("Onshape has changed and this app does not support it yet. Update the app."),
      );
    case "OnshapeTooLargeError":
      return resolve(msg("This Part Studio is too large for Weaver to load."));
    case "OnshapeUnavailableError":
      if (error.answer === undefined)
        return resolve(msg("Weaver could not reach Onshape. Check your connection."));
      switch (error.answer) {
        case "failed":
          return resolve(
            msg(
              "Onshape answered with an error. This is not your connection, and your draft stays as it is. Try again in a few minutes.",
            ),
          );
        case "unreadable":
          return resolve(
            msg(
              "Onshape sent something that Weaver cannot read yet. This is not your connection, and your draft stays as it is.",
            ),
          );
      }
  }
}

/**
 * The user has to open Onshape before it takes requests again: after a block, and after a limit that
 * does not say when it ends. A limit that does ends on its own.
 */
export const needsOnshapeOpened = (error: unknown): boolean =>
  isCadError(error) &&
  error._tag === "OnshapeBlockedError" &&
  (error.reason === "blocked" || error.retryAfterSeconds === undefined);

/**
 * Whether another Onshape account could end this error than the one that is signed in now, `accountId`. For a
 * document that this one may not open, nobody knows which.
 */
export const needsOtherAccount = (error: unknown, accountId: string): boolean =>
  isCadError(error) &&
  (error._tag === "OnshapeWrongAccountError"
    ? error.expected !== accountId
    : error._tag === "CadRequestError" && error.reason === "no-access");

/**
 * Why this computer stopped building a shape, for people. What the engine says about a feature that it
 * has no way to build is for programmers and agents, so here is its name instead.
 */
export function stopText(stop: CadLocalStop, resolve: MessageResolver): string {
  const { message, unbuildable: name, noShapeWhy } = stop;
  if (name === undefined) return message;
  const plain = resolve(msg`Weaver cannot build “${{ name }}” on this computer yet.`);
  return noShapeWhy === undefined ? plain : `${plain} ${noShapeWhy}`;
}

/** Any failure of a CAD call, in the user's language. */
export const cadFailureText = (error: unknown, resolve: MessageResolver): string =>
  isCadError(error)
    ? cadErrorText(error, resolve)
    : (errorDisplayMessage(error, resolve) ?? resolve(msg("Something went wrong. Try again.")));

/** Why a model cannot be shown, in the user's language. Null when nobody knows. */
export function modelFailureText(error: unknown, resolve: MessageResolver): string | null {
  if (isCadError(error)) return cadErrorText(error, resolve);
  if (isServerLost(error)) return resolve(msg("Loading it broke off several times."));
  if (!isCadViewerError(error)) return null;
  switch (error.reason) {
    case "unsupported":
      return resolve(msg("3D graphics (WebGL 2) did not work on this device."));
    case "invalid-model":
      return resolve(msg("Weaver could not read its file."));
    case "out-of-memory":
      return resolve(msg("The graphics card does not have enough free memory for it."));
    case "lost":
      return resolve(msg("The 3D graphics stopped more than once."));
    case "unexpected":
    case "not-loaded":
    case "superseded":
    case "disposed":
      return null;
  }
}
