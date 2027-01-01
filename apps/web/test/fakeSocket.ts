// Serves the fake environment over the app's own WebSocket, so a test needs no module mocks and
// every message passes through the real RPC schemas in both directions.
import { RpcScopeAuthorization, WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";

import { answerTo } from "./fakeEnvironment";

/** One end of an in-page connection. What it sends arrives at `peer`. */
class SocketEnd extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  binaryType: BinaryType = "arraybuffer";
  peer: SocketEnd | null = null;
  /** Called once someone listens, before which a message would be lost. */
  onListening: (() => void) | null = null;

  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
    super.addEventListener(...args);
    if (args[0] === "message") this.onListening?.();
  }

  send(data: unknown): void {
    queueMicrotask(() => this.peer?.dispatchEvent(new MessageEvent("message", { data })));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: true }));
    this.peer?.close(code, reason);
  }
}

const RealWebSocket = globalThis.WebSocket;

/**
 * Answers every socket the app opens to its environment, for as long as the test file's page lives:
 * the app waits longer before each reconnect, so one connection serves all the file's tests.
 */
export function installFakeSocket() {
  let latest: SocketEnd | null = null;
  let isReachable = Promise.resolve();
  const accepted = Effect.runSync(Queue.unbounded<SocketEnd>());

  const layerSocketServer = Layer.succeed(SocketServer.SocketServer)({
    // An in-page server has none, and nothing here asks.
    address: undefined as never,
    run: (handler) =>
      Queue.take(accepted).pipe(
        Effect.flatMap((end) =>
          Socket.fromWebSocket(
            // The end implements what Socket uses of a WebSocket.
            Effect.succeed(end as unknown as WebSocket),
            { disableReconnects: true },
          ),
        ),
        Effect.flatMap((socket) => Effect.forkChild(handler(socket))),
        Effect.forever,
      ),
  });
  const answers = Object.fromEntries(
    [...WsRpcGroup.requests.keys()].map((method) => [
      method,
      (input: never) => answerTo(method)(input),
    ]),
  );
  Effect.runFork(
    Layer.launch(
      RpcServer.layer(WsRpcGroup, { disableTracing: true }).pipe(
        // Each answer is checked by its RPC's schema as it is sent.
        Layer.provide(WsRpcGroup.toLayer(answers as never)),
        Layer.provide(Layer.succeed(RpcScopeAuthorization)((effect) => effect)),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide([RpcSerialization.layerJson, layerSocketServer]),
      ),
    ),
  );

  function connect(url: string | URL, protocols?: string | string[]) {
    // The test runner's own sockets.
    if (new URL(url, window.location.href).pathname !== "/ws") {
      return new RealWebSocket(url, protocols);
    }
    const [near, far] = [new SocketEnd(), new SocketEnd()];
    near.peer = far;
    far.peer = near;
    far.readyState = WebSocket.OPEN;
    far.onListening = () =>
      void isReachable.then(() => {
        near.readyState = WebSocket.OPEN;
        near.dispatchEvent(new Event("open"));
      });
    Effect.runSync(Queue.offer(accepted, far));
    latest = near;
    return near;
  }
  Object.assign(globalThis, { WebSocket: Object.assign(connect, RealWebSocket) });
  return {
    /**
     * Loses the connection, as when the network goes away. The app connects again on its own, but not
     * before `until`.
     */
    drop: (until = Promise.resolve()) => {
      isReachable = until;
      latest?.close(1006);
    },
  };
}
