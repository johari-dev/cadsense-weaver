import { type CadLocalError, OrchestratorMcpFailure } from "@t3tools/contracts";

/** For a tool that waited for an edit in vain. */
export const STILL_EDITING =
  "An edit of yours is still running, so this may be the draft from before it. Use cad_read again later.";

export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** A CAD service's error as an agent should read it. */
export const toFailure = (error: CadLocalError) => {
  if (error._tag === "CadNotAvailableError" || error.reason === "storage-failed")
    return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  switch (error.reason) {
    case "no-local-copy":
      return invalid(
        "This thread has no Part Studio. Only the user can import one. Tell them how: in the desktop app, open CAD in the panel to the right of this chat and paste the link of a Part Studio there. If an assembly is open there, click one of their own parts on it and choose Open part. If they asked you to make a new part, start it with cad_start.",
      );
    case "draft-changed":
      return invalid(
        "The draft changed since that revision. Nothing was saved. Use cad_read again.",
      );
    default:
      return invalid(`${error.message} Nothing was saved.`);
  }
};
