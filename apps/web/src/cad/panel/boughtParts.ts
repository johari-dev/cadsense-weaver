import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CadAssembly,
  CadBoughtAnswer,
  CadBoughtPart,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "./cadEnvironment";

/** Names one in this list. The same part at another version is another one. */
export const boughtId = ({ source, partId }: Pick<CadBoughtPart, "source" | "partId">) =>
  [source.documentId, source.versionId, source.elementId, partId].join(" ");

/** What tells apart two of one name, such as two versions of a part. Agents see it so too. */
export const boughtLabel = ({ name, tab, version }: CadBoughtPart) =>
  `${name} (${tab}, ${version})`;

type Choice = Extract<CadBoughtAnswer, { readonly _tag: "choose" }>;

/** The parts of other documents that the user has loaded from links. Null where the server offers none. */
export function useBoughtParts({ environmentId, threadId }: ScopedThreadRef, { ref }: CadAssembly) {
  const loaded = useEnvironmentQuery(
    cadEnvironment.boughtParts({ environmentId, input: { threadId } }),
  ).data;
  // One of this very document was loaded beside another robot. Here it is the user's own.
  const parts = loaded?.filter(({ source }) => source.documentId !== ref.documentId) ?? null;
  const [state, setState] = useState<{
    readonly isLoading: boolean;
    readonly failure: unknown;
    /** What there is to choose from behind a link, until the user has. */
    readonly choice: Choice | null;
  }>({ isLoading: false, failure: null, choice: null });
  const quiet = { reportFailure: false };
  const load = useAtomCommand(cadEnvironment.loadBoughtPart, quiet);
  const forget = useAtomCommand(cadEnvironment.forgetBoughtPart, quiet);
  if (parts === null) return null;
  return {
    parts,
    ...state,
    /** Gives the part once it is in the list. Only ever for a click of the user. */
    load: async (url: string, partId?: CadBoughtPart["partId"]) => {
      setState({ ...state, isLoading: true, failure: null });
      const result = await load({
        environmentId,
        input: { threadId, url, ...(partId !== undefined && { partId }) },
      });
      if (result._tag === "Failure") {
        // Without an answer, the list says whether it was loaded.
        const failure = isAtomCommandOutcomeUnknown(result)
          ? null
          : squashAtomCommandFailure(result);
        setState({ isLoading: false, failure, choice: null });
        return null;
      }
      const answer = result.value;
      setState({
        isLoading: false,
        failure: null,
        choice: answer._tag === "choose" ? answer : null,
      });
      return answer._tag === "loaded" ? answer.part : null;
    },
    /** The user typed another link, which none of this is about. */
    startOver: () => setState({ isLoading: false, failure: null, choice: null }),
    forget: async ({ source, partId }: CadBoughtPart) => {
      const result = await forget({ environmentId, input: { threadId, source, partId } });
      if (result._tag === "Failure" && !isAtomCommandOutcomeUnknown(result))
        setState({ ...state, failure: squashAtomCommandFailure(result) });
    },
  };
}
export type BoughtParts = NonNullable<ReturnType<typeof useBoughtParts>>;
