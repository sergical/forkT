import { cdp } from "vite-plus/test/browser";

/**
 * Follows the page's requests under `/__test-pending/`, which the test server never answers.
 * Fetch.enable can reply before interception reaches the test frame, and on a busy runner CDP
 * events arrive later than waitFor's 1s, so these hold the request open and await the events.
 */
export async function watchPendingRequests() {
  const session = cdp();
  const sent: Array<string> = [];
  const events = new Map<string, PromiseWithResolvers<void>>();
  const event = (key: string) => {
    const known = events.get(key) ?? Promise.withResolvers<void>();
    events.set(key, known);
    return known;
  };
  const onSent = ({ requestId, request }: { requestId: string; request: { url: string } }) => {
    if (!request.url.includes("/__test-pending/")) return;
    event(`sent:${sent.push(requestId) - 1}`).resolve();
  };
  const onFailed = ({ requestId, canceled }: { requestId: string; canceled?: boolean }) => {
    if (canceled) event(`canceled:${requestId}`).resolve();
  };
  session.on("Network.requestWillBeSent", onSent);
  session.on("Network.loadingFailed", onFailed);
  await session.send("Network.enable");
  return {
    /** Every request sent so far. */
    sent,
    /** Resolves once the request with this index, in sending order, is sent. */
    request: (index: number) => event(`sent:${index}`).promise.then(() => sent[index]!),
    canceled: (requestId: string) => event(`canceled:${requestId}`).promise,
    [Symbol.asyncDispose]: async () => {
      session.off("Network.requestWillBeSent", onSent);
      session.off("Network.loadingFailed", onFailed);
      await session.send("Network.disable");
    },
  };
}
