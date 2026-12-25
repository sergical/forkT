import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Coordinator from "./ForkCoordinatorService.ts";
import * as Store from "./ForkCoordinatorStore.ts";
import * as Memory from "./ForkMemoryService.ts";
import * as Handoffs from "./ProjectHandoffRequests.ts";
import * as Dream from "./ForkDreamService.ts";

const coordinator = Coordinator.layer.pipe(
  Layer.provideMerge(Store.layer),
  Layer.provide(FetchHttpClient.layer),
);
export const layer = Dream.layer.pipe(
  Layer.provideMerge(
    Layer.merge(Handoffs.layer.pipe(Layer.provideMerge(coordinator)), Memory.layer),
  ),
);
