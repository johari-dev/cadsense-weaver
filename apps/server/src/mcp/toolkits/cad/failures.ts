import { type CadLocalError, OrchestratorMcpFailure } from "@t3tools/contracts";

export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** A CAD service's error as an agent should read it. */
export const toFailure = (error: CadLocalError) => {
  if (error._tag === "CadNotAvailableError" || error.reason === "storage-failed")
    return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  switch (error.reason) {
    case "no-local-copy":
      return invalid(
        "This thread has no Part Studio. Only the user can import one: they open CAD in the panel to the right of this chat and paste the link of a Part Studio or an assembly there. Tell them so. If they asked you to make a new part, start it with cad_start.",
      );
    case "draft-changed":
      return invalid(
        "The draft changed since that revision. Nothing was saved. Use cad_read again.",
      );
    default:
      return invalid(`${error.message} Nothing was saved.`);
  }
};
