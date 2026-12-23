import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  CadDraft,
  CadDraftVersionSummary,
  CadModelSource,
  CadUpdateDraftInput,
  CadUpdateDraftResult,
  OnshapeFeature,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { ComponentType, ReactNode } from "react";

import { isElectron } from "../../env";
import { openOnshapeSignIn } from "../../state/onshape";
import { CadModelView } from "../store/CadModelView";
import type { CadViewer } from "../viewer/cadViewerTypes";

/**
 * `still` is a stored picture of the last view, shown until the live model can take its place.
 * `empty` means the server has no model for that source.
 */
export type CadModelPhase = "loading" | "still" | "live" | "empty" | "failed";

export interface CadModelSlotProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly source: CadModelSource;
  /** Changes whenever `source` has another model than before. */
  readonly revision: string;
  /** Everything that floats over the model. `viewer` is there while exactly this model is live. */
  readonly children: (phase: CadModelPhase, viewer: CadViewer | null) => ReactNode;
}

export interface CadEditSlotProps {
  readonly threadRef: ScopedThreadRef;
  /** For picking on the model. Null until the model shown is live. */
  readonly viewer: CadViewer | null;
  readonly draft: CadDraft;
  /** Newest first. Empty until it is known. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  /** An earlier version's features, null if they could not be read. */
  readonly readVersion: (revision: number) => Promise<ReadonlyArray<OnshapeFeature> | null>;
  /** Edits made now would be lost, because a batch of this draft is on its way into Onshape. */
  readonly readOnly: boolean;
  /** False while a card needs the toolbar's place at the bottom. */
  readonly toolbar: boolean;
  readonly updateDraft: (
    input: CadUpdateDraftInput,
  ) => Promise<AtomCommandResult<CadUpdateDraftResult, unknown>>;
}

/** The parts of the panel that live outside this folder. Their folders fill them in below. */
export interface CadPanelSlots {
  /**
   * Fills the panel with the viewer or the stored picture (`cad/viewer`, `cad/store`). Stays mounted
   * when the panel goes to another thread whose status it already has.
   */
  readonly Model: ComponentType<CadModelSlotProps>;
  /** Features, variables and editing controls, drawn over the model (`cad/edit`). */
  readonly EditLayer: ComponentType<CadEditSlotProps>;
  /** Opens Onshape's sign-in page. Null where this app cannot. */
  readonly signIn: (() => void) | null;
}

export const cadPanelSlots: CadPanelSlots = {
  Model: CadModelView,
  EditLayer: () => null,
  signIn: isElectron ? () => void openOnshapeSignIn() : null,
};
