export type RequestState =
  | { readonly status: "idle" | "running" }
  | { readonly status: "failed"; readonly error: string };

export const IDLE_REQUEST: RequestState = { status: "idle" };
