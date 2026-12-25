import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as Headers from "effect/http/Headers";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcMessage from "effect/rpc/RpcMessage";

import { RpcInstrumentation, makeRpcInstrumentationLayer } from "./RpcInstrumentation.ts";

it.effect("continues the client's trace when the request carries a client span", () =>
  Effect.gen(function* () {
    const middleware = yield* RpcInstrumentation;
    let rpcSpan: Tracer.Span | undefined;
    const handler = Effect.gen(function* () {
      rpcSpan = yield* Effect.currentSpan;
    }).pipe(Effect.orDie, Effect.asVoid);
    const client = Tracer.externalSpan({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
    });

    yield* middleware(handler as never, {
      client: new Rpc.ServerClient(0),
      requestId: RpcMessage.RequestId(1),
      remoteParentSpan: client,
      rpc: Rpc.make(WS_METHODS.reviewGetDiffPreview),
      payload: {},
      headers: Headers.empty,
    }).pipe(Effect.withSpan("GET /ws"), Effect.orDie);

    assert.equal(rpcSpan!.traceId, client.traceId);
    assert.equal(Option.getOrUndefined(rpcSpan!.parent)?.spanId, client.spanId);
  }).pipe(
    Effect.provide(makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined })),
  ),
);
