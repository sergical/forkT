/** One request at a time: an error belongs to the last attempt and never outlives the next one. */
export type RequestState =
  | { readonly status: "idle" | "running" }
  | { readonly status: "failed"; readonly error: string };

export const IDLE_REQUEST: RequestState = { status: "idle" };
