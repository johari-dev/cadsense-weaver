import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  createEnvironmentRpcCommand,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadModelSource,
  type ScopedThreadRef,
  CAD_WS_METHODS,
  CadNotAvailableError,
  CadRequestError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPreparedConnection } from "../../state/session";
import type { CadPictureSlotProps, CadShownSlotProps, CadShownSource } from "../panel/slots";
import {
  type CadModelRequest,
  type CadModelState,
  type CadModelStoreInput,
  createCadModelStore,
  type OpenCadModel,
} from "./cadModelStore";
import { cadHeaderEnd, readCadHeader } from "../viewer/cadGeometry";
import { followClayView } from "../clayView";
import { createCadStills } from "./cadStills";
import { CadServerLostError, downloadModel } from "./downloadModel";

/** Room for about four full robots, and hundreds of single parts. */
const GPU_LIMIT_BYTES = 1024 ** 3;

/** Of so many shapes that were asked for, one may still come on screen late. */
const MAX_FACTS = 20;

/** Asking while disconnected fails at once and costs nothing. */
const RECONNECT_CHECK_MS = 500;

const readModelCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cad:read-model",
  tag: CAD_WS_METHODS.readModel,
});
const readRobotCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cad:read-assembly-model",
  tag: CAD_WS_METHODS.readAssemblyModel,
});
const isNotAvailable = Schema.is(CadNotAvailableError);
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isRequestError = Schema.is(CadRequestError);

const stills = createCadStills();
void stills.warmUp();

function modelUrl({ environmentId }: ScopedThreadRef, relativeUrl: string) {
  const connection = readPreparedConnection(environmentId);
  const url = connection && resolveAssetUrl(connection.httpBaseUrl, relativeUrl);
  if (!url) throw new CadServerLostError();
  return url;
}

const modelFiles: Pick<CadModelStoreInput, "readModel" | "download"> = {
  readModel: async ({ environmentId, threadId }, source, signal) => {
    while (true) {
      const quiet = { reportFailure: false };
      const result = await (source._tag === "assembly"
        ? runAtomCommand(
            appAtomRegistry,
            readRobotCommand,
            {
              environmentId,
              input: {
                threadId,
                ...(source.draftModelId && { draftModelId: source.draftModelId }),
              },
            },
            quiet,
          )
        : runAtomCommand(
            appAtomRegistry,
            readModelCommand,
            {
              environmentId,
              input: {
                threadId,
                source:
                  source._tag === "local" && source.preview
                    ? { _tag: "batch", batchId: source.preview.batchId }
                    : source,
              },
            },
            quiet,
          ));
      if (result._tag === "Success") return result.value;
      const error = squashAtomCommandFailure(result);
      if (isNotAvailable(error) || (isRequestError(error) && error.reason === "no-model")) {
        return null;
      }
      const isDisconnected = isUnavailable(error) || isAtomCommandOutcomeUnknown(result);
      if (!isDisconnected || !signal || signal.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_CHECK_MS));
      signal.throwIfAborted();
    }
  },
  download: async (thread, file, signal) =>
    downloadModel(modelUrl(thread, file.relativeUrl), file.byteLength, signal),
};

/** Assembly files omit their parts' feature ids. Recover them from exactly the
 * Part Studio model used for this occurrence, without loading another viewer. */
export async function readEditBody(
  thread: ScopedThreadRef,
  source: CadModelSource,
  partId: string,
  expectedModelId: string | null,
  signal: AbortSignal,
) {
  const file = await modelFiles.readModel(thread, source, signal);
  if (!file || signal.aborted || (expectedModelId !== null && file.modelId !== expectedModelId))
    return null;
  if (
    source._tag === "synced" &&
    (!("microversionId" in file) || file.microversionId !== source.base?.microversionId)
  )
    return null;
  // Most headers fit in the first range. Never download the studio's mesh just to pick on the robot.
  const url = modelUrl(thread, file.relativeUrl);
  const range = async (start: number, end: number) => {
    const response = await fetch(url, {
      signal,
      cache: "no-store",
      headers: { Range: `bytes=${start}-${end - 1}` },
    });
    if (!response.ok || (start > 0 && response.status !== 206)) throw new CadServerLostError();
    return response.arrayBuffer();
  };
  let bytes = await range(0, Math.min(file.byteLength, 64 * 1024));
  const end = cadHeaderEnd(bytes);
  if (end > file.byteLength) return null;
  if (bytes.byteLength < end) {
    const rest = await range(bytes.byteLength, end);
    if (bytes.byteLength + rest.byteLength !== end) return null;
    const all = new Uint8Array(end);
    all.set(new Uint8Array(bytes));
    all.set(new Uint8Array(rest), bytes.byteLength);
    bytes = all.buffer;
  }
  signal.throwIfAborted();
  const body = readCadHeader(bytes).header.parts.find((part) => part.partId === partId);
  if (!body) return null;
  const { faceIds, edgeIds, faceFeatureIds } = body;
  return { faceIds, edgeIds, faceFeatureIds };
}

const cadModels = createCadModelStore({
  createViewer: async () => {
    const viewer = (await import("../viewer/cadViewer")).createCadViewer((canvas) => {
      const frame = canvas.closest("[data-cad-frame]");
      if (!frame) return null;
      const style = getComputedStyle(frame);
      return { x: parseFloat(style.paddingLeft), y: parseFloat(style.paddingBottom) };
    });
    followClayView(viewer);
    return viewer;
  },
  ...modelFiles,
  stills,
  gpuLimitBytes: GPU_LIMIT_BYTES,
});

export const viewAtSend = cadModels.viewAtSend;
export const prepareCadModel = cadModels.prepare;
export const warmUpCadViewer = cadModels.warmUp;

/**
 * One of a thread's models, filling its parent, with `children` over it. `revision` comes from
 * the server's live status: a new one means the model may have changed. The phase is
 * live, and `viewer` set, only while exactly this model is on screen. `visible` is not used: a panel
 * sliding shut keeps its picture, and unmounts when it is gone.
 */
export function CadModelView<Source extends CadShownSource, Facts>(
  props: CadShownSlotProps<Source, Facts>,
) {
  const { revision } = props;
  const host = useRef<HTMLDivElement>(null);
  const opened = useRef<OpenCadModel>(null);
  // The parent may pass new objects for the same thread and model, so the effects go by their ids.
  const { environmentId, threadId } = props.threadRef;
  const thread = JSON.stringify([environmentId, threadId]);
  const request = JSON.stringify([
    environmentId,
    threadId,
    props.source,
    revision,
    props.comparing,
    props.earlier,
  ]);
  const estimateId = props.estimate?.modelId;
  const requested = useRef(request);
  /** Counts the times the user asked for it again after it failed. */
  const [attempt, setAttempt] = useState(0);
  const [reported, setReported] = useState<{
    readonly request: string;
    readonly thread: string;
    readonly state: CadModelState;
    readonly onScreen: Facts | null;
  }>();
  /** What was said about each shape that was asked for, by the request. */
  const factsOf = useRef(new Map<string, Facts>());
  /** The request that is on screen, whose facts are kept for as long as that. */
  const visible = useRef<string>(null);
  // What was reported for another request is about another model, even in the render that asks for
  // this one: children label and measure what they are told is live.
  const state: CadModelState =
    reported?.request === request ||
    (reported?.thread === thread &&
      reported.state.phase === "loading" &&
      reported.state.estimating) ||
    (reported?.thread === thread &&
      (reported.state.phase === "live" || reported.state.phase === "still") &&
      (reported.state.modelId === props.modelId ||
        (reported.state.phase === "live" &&
          (reported.state.modelId === props.matches ||
            reported.state.modelId === props.comparing))))
      ? reported.state
      : { phase: "loading", onScreen: null };
  const isShown = state.phase === "live" || state.phase === "still";

  // Layout effects, so a still is in place before the browser paints the thread's text.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the model outside React for as long as the panel shows this thread
  useLayoutEffect(() => {
    if (!host.current) return;
    const nameOf = ({ source, revision: asked, comparing, earlier }: CadModelRequest) =>
      JSON.stringify([environmentId, threadId, source, asked, comparing, earlier]);
    const model = cadModels.open({ environmentId, threadId }, host.current, (next) => {
      visible.current =
        next.phase === "live" || next.phase === "still"
          ? requested.current
          : next.phase === "loading" && next.onScreen !== null
            ? nameOf(next.onScreen)
            : null;
      const onScreen = factsOf.current.get(visible.current ?? "") ?? null;
      setReported({ thread, request: requested.current, state: next, onScreen });
    });
    opened.current = model;
    return () => {
      opened.current = null;
      model.close();
    };
  }, [environmentId, threadId, thread]);
  const show = useEffectEvent(() =>
    opened.current?.show({
      source: props.source,
      revision,
      modelId: props.modelId,
      estimate: props.estimate,
      replacesEstimate: props.replacesEstimate,
      matches: props.matches,
      comparing: props.comparing,
      isHeld: props.isHeld ?? false,
      keepView: props.keepView ?? false,
      earlier: props.earlier,
      drawnFrom: props.drawnFrom,
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- before the effect below, so that they are known when the store tells what is on screen
  useLayoutEffect(() => {
    const known = factsOf.current;
    known.delete(request);
    known.set(request, props.facts);
    for (const oldest of known.keys())
      if (known.size > MAX_FACTS && oldest !== visible.current) known.delete(oldest);
  }, [request, props.facts]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs after the effects above, one of which may have opened another thread
  useLayoutEffect(() => {
    requested.current = request;
    show();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another attempt asks for the same again
  }, [request, estimateId, props.isHeld, attempt]);
  const drawnFrom = props.drawnFrom && JSON.stringify(props.drawnFrom);
  const label = useEffectEvent(() => opened.current?.label(props.drawnFrom));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- after the effect above, because the draft's history can come after its drawing, which must not be asked for again because of that
  useLayoutEffect(() => {
    label();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- what is known by now about the drawing that was asked for
  }, [drawnFrom]);

  return (
    <div className="relative size-full">
      <div
        ref={host}
        className="absolute inset-0 overflow-hidden [translate:var(--cad-slide,0px)] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out"
      />
      {props.children(
        state.phase === "loading" && state.resident ? "switching" : state.phase,
        state.phase === "live" ? state.viewer : null,
        isShown ? props.facts : (reported?.onScreen ?? null),
        state.phase === "failed"
          ? { error: state.error, retry: () => setAttempt(attempt + 1) }
          : null,
        state.phase === "loading" ? state.select : undefined,
        state.phase === "loading" && state.estimating,
        state.phase === "loading" ? state.onScreen?.estimate : undefined,
      )}
    </div>
  );
}

/**
 * A small copy of a model's last view, filling its parent. Until there is one of exactly this model,
 * the one before it stays and is faint. Give it a key per thread.
 */
export function CadModelPicture(props: CadPictureSlotProps) {
  const { revision } = props;
  const { environmentId, threadId } = props.threadRef;
  const canvas = useRef<HTMLCanvasElement>(null);
  const request = JSON.stringify([environmentId, threadId, props.source, revision]);
  /** What the canvas has a picture of, null when that is no longer the model it was asked for. */
  const [drawn, setDrawn] = useState<string | null>();
  const [isEmpty, setEmpty] = useState(true);
  const draw = (tile: ImageBitmap | null, of: string) => {
    setDrawn(tile === null ? null : of);
    if (tile === null || canvas.current === null) return;
    setEmpty(false);
    canvas.current.width = tile.width;
    canvas.current.height = tile.height;
    canvas.current.getContext("2d")?.drawImage(tile, 0, 0);
    tile.close();
  };
  // A late tile belongs to the model it was asked for, not to the newest one.
  const watch = useEffectEvent((of: string) =>
    cadModels.watchTile({ environmentId, threadId }, props.source, revision, (tile) =>
      draw(tile, of),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pictures are kept outside React, and the request names the model
  useEffect(() => watch(request), [request]);
  return (
    <>
      {isEmpty ? props.fallback : null}
      <canvas
        ref={canvas}
        width={1}
        height={1}
        aria-hidden
        hidden={isEmpty}
        data-preview={
          isEmpty
            ? drawn === undefined
              ? "pending"
              : "empty"
            : drawn === request
              ? "current"
              : "older"
        }
        className="size-full data-[preview=older]:opacity-35"
      />
    </>
  );
}
