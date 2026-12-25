import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

export const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");

const transcript = NodeFS.readFileSync(
  new URL(
    "../../apps/server/testkit/fixtures/proposed_plan/codex_transcript.ndjson",
    import.meta.url,
  ),
  "utf8",
)
  .trim()
  .split("\n")
  .map(JSON.parse)
  .filter((row) => row.type === "emit_inbound");
export const recorded = (method) =>
  transcript.find((row) => row.label === method && row.frame.id)?.frame.result;

export function finishTurn(threadId, turn, error) {
  const ended = error
    ? {
        status: "failed",
        error: { message: error.message, additionalDetails: null, codexErrorInfo: null },
      }
    : { status: "completed" };
  send({ method: "turn/completed", params: { threadId, turn: { ...turn, ...ended } } });
}

export async function callMcp(connection, method, params, id) {
  const { server, session } = connection;
  if (new URL(server.url).hostname !== "127.0.0.1")
    throw new Error("Expected isolated loopback server");
  const res = await fetch(server.url, {
    method: "POST",
    headers: {
      ...server.http_headers,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(session && { "mcp-session-id": session }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  connection.session = res.headers.get("mcp-session-id") ?? session;
  const body = await res.text();
  if (!res.ok) throw new Error("Fixture MCP request failed: " + res.status);
  if (id === undefined) return;
  const msg = JSON.parse(
    body.startsWith("{")
      ? body
      : body
          .split("\n")
          .find((line) => line.startsWith("data:"))
          .slice(5),
  );
  if (msg.error || msg.result?.isError)
    throw new Error(msg.error?.message ?? msg.result.content[0].text);
  return msg.result;
}

export async function connect(connection, clientName) {
  if (connection.session) return;
  await callMcp(
    connection,
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: clientName, version: "1" },
    },
    1,
  );
  await callMcp(connection, "notifications/initialized", {});
}

export async function callTool(connection, name, args) {
  const result = await callMcp(
    connection,
    "tools/call",
    { name, arguments: args },
    NodeCrypto.randomUUID(),
  );
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

/** Answers what every signed-in recorded account is asked besides its turns. */
export function answerAccount({ id, method, params }, { home, model, threads }) {
  if (method === "account/rateLimits/read") {
    const primary = JSON.parse(NodeFS.readFileSync(`${home}/session-window.json`, "utf8"));
    send({
      id,
      result: {
        rateLimits: { limitId: "codex", planType: "pro", primary },
        rateLimitsByLimitId: null,
        rateLimitResetCredits: null,
        accountId: null,
      },
    });
    return;
  }
  const responses = {
    "account/read": {
      account: { type: "chatgpt", email: "warehouse@example.invalid", planType: "pro" },
      requiresOpenaiAuth: true,
    },
    "config/read": { config: {}, origins: {} },
    "model/list": {
      data: [
        {
          id: model,
          model,
          displayName: model,
          description: model,
          hidden: false,
          isDefault: true,
          serviceTiers: [],
          additionalSpeedTiers: [],
          inputModalities: ["text"],
          supportsPersonality: false,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        },
      ],
      nextCursor: null,
    },
    "skills/list": { data: [] },
    "thread/read": { thread: threads.get(params?.threadId)?.thread },
    "thread/unsubscribe": { status: "unsubscribed" },
  };
  send({ id, result: responses[method] ?? recorded(method) ?? {} });
}
