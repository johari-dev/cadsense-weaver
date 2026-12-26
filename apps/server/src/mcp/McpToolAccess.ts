import type { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import type { Tool, Toolkit } from "effect/ai";

import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { assertFullAccess, assertLiveCaller, type Caller, loadCaller } from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  private constructor(token: typeof builtHere, handle: Handler) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
  }
  static {
    declare = (handle) => new Declaration(builtHere, handle);
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
  }
}

const liveCaller = loadCaller().pipe(Effect.tap(assertLiveCaller));

/** Changes nothing, so any credential the server issued may call it. */
export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) => declare(handle);

// Each of these reads holds one of the server's four SQLite readers for seconds on a large
// database. A burst of agents reading history took every reader, and UI reads waited behind them.
const historyReads = Semaphore.makeUnsafe(2);

/** A read over many threads or a whole timeline. Only two run at once; the rest wait their turn. */
export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => historyReads.withPermits(1)(handle(params)));

/**
 * Acts for the calling thread, which must still have a live run. `around` begins before that is known, for
 * what others have to hear at once. It must change nothing by itself.
 */
export const actsAsCaller = <P, A, E, R, R2 = never>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  around: <A1, E1, R1>(
    call: Effect.Effect<A1, E1, R1>,
  ) => Effect.Effect<A1, E1, R1 | R2 | McpInvocationContext.McpInvocationContext> = (call) => call,
) => declare((params: P) => around(liveCaller.pipe(Effect.andThen(handle(params)))));

/** Changes app settings. `check` repeats the caller's checks after waits: its modes may have changed. */
export const writesSettings = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, Effect.Services<typeof liveCaller>>,
  ) => Effect.Effect<A, E, R>,
) => {
  const check = liveCaller.pipe(
    Effect.tap((caller) =>
      assertFullAccess(caller, "Changing settings needs a thread with full access."),
    ),
  );
  return declare((params: P) => check.pipe(Effect.andThen(handle(params, check))));
};

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> =>
  handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.map(build, checkedHandlers) : checkedHandlers(build),
    ),
  );
