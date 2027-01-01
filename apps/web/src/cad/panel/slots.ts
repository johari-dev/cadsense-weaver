import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  CadAssembly,
  CadAssemblyModelFile,
  CadBatch,
  CadDraft,
  CadDraftVersion,
  CadDraftVersionSummary,
  CadLocalResult,
  CadPreviewModel,
  CadMilestone,
  CadMilestoneId,
  CadModelSource,
  CadPartStudioRef,
  CadSizeEstimate,
  CadUpdateDraftInput,
  CadUpdateDraftResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { ComponentType, ReactNode } from "react";

import { CadEditLayer } from "../edit/CadEditLayer";
import type { DraftWriter } from "../edit/cadEditing";
import { isElectron } from "../../env";
import { changeOnshapeAccount, openOnshapeSignIn } from "../../state/onshape";
import { CadModelPicture, CadModelView, readEditBody } from "../store/CadModelView";
import type { LastDrawing } from "../store/cadModelStore";
import type { CadViewer } from "../viewer/cadViewerTypes";

/**
 * `still` is a stored picture of the last view, shown until the live model can take its place.
 * `earlier` is one too, but of the draft's previous drawing and not of the source that was asked for.
 * `empty` means the server has no model for that source.
 */
export type CadModelPhase =
  | "loading"
  | "switching"
  | "still"
  | "earlier"
  | "live"
  | "empty"
  | "failed";

/** Why a model could not be shown, once the store has given up on it. */
export interface CadModelFailure {
  readonly error: unknown;
  /** Starts over. */
  readonly retry: () => void;
}

/** A shape, and what the panel says about it. */
export interface CadShapeFacts {
  readonly source: CadModelSource;
  /** The copy that requested this picture can change before the viewer finishes drawing it. */
  readonly base: string;
  readonly part: CadPartStudioRef | undefined;
  readonly sizes: CadDraft["variableChanges"] | undefined;
  readonly restored?: {
    receipt: CadBatch;
    draftRevision: number;
    revision: string;
    modelId: string | undefined;
  };
  readonly studioPicture: boolean;
  /** A batch can be checked again while its previous file is still on screen. */
  readonly checkedBranch?: CadBatch["checkedBranch"];
  /** The rebuild that made this computer's shape. */
  readonly localResult: CadLocalResult | null;
  readonly milestone: CadMilestone | null;
}

/** Whatever the server has a file to draw of. */
export type CadShownSource = CadModelSource | CadAssemblyModelFile["source"];

/** `Facts` is what the panel says about each model, so that it can go on saying it while the next one loads. */
export interface CadShownSlotProps<Source extends CadShownSource, Facts> {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly source: Source;
  /** Changes whenever `source` has another model than before. */
  readonly revision: string;
  /** When already known, the content id of the file at this revision. */
  readonly modelId?: string | undefined;
  /** Display only. Never a source for readModel, tools or saved pictures. */
  readonly estimate?: CadSizeEstimate | undefined;
  /** A real file for this edit may keep the estimate visible until its first frame. */
  readonly replacesEstimate?:
    | Pick<CadSizeEstimate, "source" | "draftRevision" | "baseModelId">
    | undefined;
  /** A local assembly already on screen with the same shape and positions. */
  readonly matches?: string | undefined;
  /** Keep only this already live preview while the surface check runs. */
  readonly comparing?: string | undefined;
  /** Of `source`. */
  readonly facts: Facts;
  /** It is there only while a button is held, so the view stays as it is. */
  readonly isHeld?: boolean;
  /** The user picked this version for comparison, rather than editing the part. */
  readonly keepView?: boolean;
  /** Of which draft a local `source` is a drawing. */
  readonly drawnFrom?: { readonly key: string; readonly part: string } | undefined;
  /** Without a drawing of `draft`, its last one up to edit `to` is better than `source`. Null until known. */
  readonly earlier?: LastDrawing | undefined;
  /**
   * Everything that floats over the model. `viewer` is there while exactly this model is live.
   * `onScreen` is what can be seen, which is the model before this one while this one loads.
   * `failure` is there while the phase is `failed`.
   */
  readonly children: (
    phase: CadModelPhase,
    viewer: CadViewer | null,
    onScreen: Facts | null,
    failure: CadModelFailure | null,
    selectWhileLoading?: (ids: readonly string[]) => void,
    /** True while the displayed frame is estimated, including during replacement. */
    estimating?: boolean,
    /** Unlike the tool lock above, this starts only after the viewer shows the estimate. */
    paintedEstimate?: CadSizeEstimate,
  ) => ReactNode;
}
export type CadModelSlotProps = CadShownSlotProps<CadModelSource, CadShapeFacts>;
export type CadRobotSlotProps = CadShownSlotProps<CadAssemblyModelFile["source"], string | null>;

export interface CadEditCard {
  readonly used?: import("../edit/cadFeatures").PartVariables | undefined;
  readonly isOpen: boolean;
  readonly onOpen: (isOpen: boolean) => void;
  /** Null until it is on the page. */
  readonly host: HTMLElement | null;
}

export interface CadEditSlotProps {
  readonly threadRef: ScopedThreadRef;
  /** For picking on the model. Null until the model shown is live. */
  readonly viewer: CadViewer | null;
  readonly draft: CadDraft;
  readonly writer?: DraftWriter | undefined;
  /** The thread's latest batch, null when there is none. */
  readonly batch: CadBatch | null;
  /** The model on screen: as last synced, or as that batch rebuilt it, or as this computer did. */
  readonly shows: "synced" | "batch" | CadPreviewModel | CadLocalResult;
  /** Newest first. Empty until it is known. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  /** What an earlier version holds, null if it could not be read. */
  readonly readVersion: (revision: number) => Promise<CadDraftVersion | null>;
  /** Whether edits to the local draft are disabled. A running Send has its own snapshot. */
  readonly readOnly: boolean;
  /** False while there is no model to use it on. */
  readonly toolbar: boolean;
  /** A part with nothing in it yet, not even a variable to list. */
  readonly isBlank: boolean;
  /** Where it says things, at the bottom of the model. Null until the panel is there. */
  readonly wordsPlace: HTMLElement | null;
  /** Buttons for looking at the model, for the toolbar. */
  readonly viewTools: ReactNode;
  /**
   * For the assembly, which has its own toolbar: whether the card with the features and sizes is open is up to the
   * caller, and so is where it goes. Undo and redo are in it.
   */
  readonly card?: CadEditCard;
  /** The measure tool is on, so clicks on the model are not for editing. */
  readonly measuring: boolean;
  /** Call this when the user picks an editing tool. */
  readonly onStopMeasuring: () => void;
  /** Call this for Escape when no editing tool is on. Returns whether there was something to close. */
  readonly onEscape?: () => boolean;
  /** Whether something is in use that would be lost if the panel showed another model now. */
  readonly onHoldModel: (hold: boolean | "typing") => void;
  /** A field has text that is not saved, until what this returns is called. */
  readonly onTyping: (isSaving: () => boolean) => () => void;
  /** Runs an edit that saves with what it is given, for whoever has to know of it from its beginning. */
  readonly runEdit?: (
    run: (updateDraft: CadEditSlotProps["updateDraft"]) => Promise<string | null>,
  ) => Promise<string | null>;
  /** The robot the part is open beside, null without one or while it is not known. */
  readonly robot: CadAssembly | null;
  /** What this computer last made of the draft, whichever shape is on screen. */
  readonly built: CadLocalResult | null;
  /** Whether this computer builds drafts at all. Then `built` follows the draft. */
  readonly canBuild: boolean;
  /** The newest draft there is, which can be known a moment before `draft` is here. */
  readonly newestRevision: number;
  /** Puts this computer's shape of the draft on screen. Null if it is there already, or there is none. */
  readonly onShowNow: (() => void) | null;
  readonly updateDraft: (
    input: CadUpdateDraftInput,
  ) => Promise<AtomCommandResult<CadUpdateDraftResult, unknown>>;
}

/** A picture of a milestone is of whichever shape of it was last on screen here. */
export type CadPictureSource =
  | Exclude<CadModelSource, { readonly _tag: "milestone" }>
  | { readonly _tag: "milestone"; readonly milestoneId: CadMilestoneId };

export type CadPictureSlotProps = Omit<
  CadModelSlotProps,
  "source" | "visible" | "facts" | "children"
> & {
  readonly source: CadPictureSource;
  /** Shown while there is no picture at all. */
  readonly fallback?: ReactNode;
};

/** The parts of the panel that live outside this folder. Their folders fill them in below. */
export interface CadPanelSlots {
  readonly readEditBody: typeof readEditBody;
  /**
   * Fills the panel with the viewer or the stored picture (`cad/viewer`, `cad/store`). Stays mounted
   * when the panel goes to another thread whose status it already has.
   */
  readonly Model: ComponentType<CadModelSlotProps>;
  /** The same for the thread's assembly. */
  readonly Robot: ComponentType<CadRobotSlotProps>;
  /** A small picture of the last view of a model, filling its parent. Faint while it is an older one. */
  readonly Picture: ComponentType<CadPictureSlotProps>;
  /** Features, variables and editing controls, drawn over the model (`cad/edit`). */
  readonly EditLayer: ComponentType<CadEditSlotProps>;
  /** Opens Onshape's sign-in page. Null where this app cannot. */
  readonly signIn: (() => void) | null;
  /** Signs out and opens that page. Answers whether somebody is signed in after it. Null like `signIn`. */
  readonly changeAccount: (() => Promise<boolean>) | null;
}

export const cadPanelSlots: CadPanelSlots = {
  readEditBody,
  Model: CadModelView,
  Robot: CadModelView,
  Picture: CadModelPicture,
  EditLayer: CadEditLayer,
  signIn: isElectron ? () => void openOnshapeSignIn() : null,
  changeAccount: isElectron ? changeOnshapeAccount : null,
};
