import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  createEnvironmentRpcCommand,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { CAD_WS_METHODS, CadNotAvailableError, CadRequestError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPreparedConnection } from "../../state/session";
import type { CadModelSlotProps } from "../panel/slots";
import { type CadModelState, createCadModelStore, type OpenCadModel } from "./cadModelStore";
import { createCadStills } from "./cadStills";
import { CadServerLostError, downloadModel } from "./downloadModel";

/** Room for about four full robots, and hundreds of single parts. */
const GPU_LIMIT_BYTES = 1024 ** 3;

/** Asking while disconnected fails at once and costs nothing. */
const RECONNECT_CHECK_MS = 500;

const readModelCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cad:read-model",
  tag: CAD_WS_METHODS.readModel,
});
const isNotAvailable = Schema.is(CadNotAvailableError);
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isLost = Schema.is(CadServerLostError);
const isRequestError = Schema.is(CadRequestError);

/** Repeats `ask` while the server is away. Nobody waits on it without a signal, so then it just fails. */
async function untilConnected<T>(ask: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  while (true) {
    try {
      return await ask();
    } catch (error) {
      if (!signal || signal.aborted || !(isUnavailable(error) || isLost(error))) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_CHECK_MS));
    signal.throwIfAborted();
  }
}

const stills = createCadStills();
void stills.warmUp();

const cadModels = createCadModelStore({
  createViewer: async () => (await import("../viewer/cadViewer")).createCadViewer(),
  readModel: ({ environmentId, threadId }, source, signal) =>
    untilConnected(async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        readModelCommand,
        { environmentId, input: { threadId, source } },
        { reportFailure: false },
      );
      if (result._tag === "Success") return result.value;
      const error = squashAtomCommandFailure(result);
      if (isNotAvailable(error) || (isRequestError(error) && error.reason === "no-model")) {
        return null;
      }
      throw isAtomCommandOutcomeUnknown(result) ? new CadServerLostError() : error;
    }, signal),
  download: ({ environmentId }, file, signal) =>
    untilConnected(async () => {
      const connection = readPreparedConnection(environmentId);
      const url = connection && resolveAssetUrl(connection.httpBaseUrl, file.relativeUrl);
      if (!url) throw new CadServerLostError();
      return downloadModel(url, file.byteLength, signal);
    }, signal),
  stills,
  gpuLimitBytes: GPU_LIMIT_BYTES,
});

export const prepareCadModel = cadModels.prepare;
export const warmUpCadViewer = cadModels.warmUp;

/**
 * One of a thread's models, filling its parent, with `children` over it. `revision` comes from
 * the server's live status: a new one means the model may have changed. The phase is
 * live, and `viewer` set, only while exactly this model is on screen. `visible` is not used: a panel
 * sliding shut keeps its picture, and unmounts when it is gone.
 */
export function CadModelView(props: CadModelSlotProps) {
  const { revision } = props;
  const host = useRef<HTMLDivElement>(null);
  const opened = useRef<OpenCadModel>(null);
  // The parent may pass new objects for the same thread and model, so the effects go by their ids.
  const { environmentId, threadId } = props.threadRef;
  const batchId = props.source._tag === "batch" ? props.source.batchId : null;
  const request = JSON.stringify([environmentId, threadId, batchId, revision]);
  const requested = useRef(request);
  const [reported, setReported] = useState<{ readonly request: string; state: CadModelState }>();
  // What was reported for another request is about another model, even in the render that asks for
  // this one: children label and measure what they are told is live.
  const state: CadModelState =
    reported?.request === request ? reported.state : { phase: "loading" };

  // Layout effects, so a still is in place before the browser paints the thread's text.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the model outside React for as long as the panel shows this thread
  useLayoutEffect(() => {
    if (!host.current) return;
    const model = cadModels.open({ environmentId, threadId }, host.current, (next) =>
      setReported({ request: requested.current, state: next }),
    );
    opened.current = model;
    return () => {
      opened.current = null;
      model.close();
    };
  }, [environmentId, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs after the effect above, which may have opened another thread
  useLayoutEffect(() => {
    const source =
      batchId === null ? ({ _tag: "synced" } as const) : ({ _tag: "batch", batchId } as const);
    requested.current = request;
    opened.current?.show(source, revision);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the effect above opened another thread or closed this one
  }, [request, environmentId, threadId, batchId, revision]);

  return (
    <div className="relative size-full overflow-hidden">
      <div ref={host} className="absolute inset-0 overflow-hidden" />
      {props.children(state.phase, state.phase === "live" ? state.viewer : null)}
    </div>
  );
}
