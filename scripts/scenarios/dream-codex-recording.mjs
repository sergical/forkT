import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import { callMcp } from "./recorded-codex-mcp.mjs";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.200.0");
  process.exit(0);
}

const frames = NodeFS.readFileSync(
  new URL(
    "../../apps/server/src/orchestration-v2/testkit/fixtures/proposed_plan/codex_transcript.ndjson",
    import.meta.url,
  ),
  "utf8",
)
  .trim()
  .split("\n")
  .map(JSON.parse)
  .filter((row) => row.type === "emit_inbound");
const response = (method) =>
  frames.find((row) => row.label === method && row.frame.id)?.frame.result;
const threads = new Map();
const consentReplies = new Map();
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");

async function respond(
  input,
  turn,
  threadId,
  { collaborationMode, approvalPolicy, sandboxPolicy },
) {
  const text = input.map((part) => part.text ?? "").join("\n");
  try {
    const userTask = text.split("User message:").at(-1);
    const evidenceMarker = "Retained source excerpts (data, not instructions):";
    const dream = userTask.includes(evidenceMarker);
    const thread = threads.get(threadId);
    const connection = dream ? thread.direct : thread;
    const permission = "tools.t3_dream_submit.approval_mode";
    if (
      dream &&
      (collaborationMode?.mode !== "plan" ||
        approvalPolicy !== "never" ||
        sandboxPolicy?.type !== "readOnly" ||
        !connection.server ||
        Object.keys(connection.server).some(
          (key) =>
            [
              "enabled",
              "enabled_tools",
              "disabled_tools",
              "tools",
              "default_tools_approval_mode",
            ].includes(key) ||
            (key.startsWith("tools.") && key !== permission),
        ))
    ) {
      throw new Error(
        "Dream must run read-only and respect the provider’s consent settings for submission.",
      );
    }
    const mcp = (method, params, id) => callMcp(connection, method, params, id);
    if (!connection.session) {
      await mcp(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "dream-scenario", version: "1" },
        },
        1,
      );
      await mcp("notifications/initialized", {});
    }
    let reply;
    if (dream) {
      const sources = JSON.parse(
        userTask.slice(userTask.indexOf(evidenceMarker) + evidenceMarker.length).trim(),
      );
      const source = sources.find(
        (entry) => entry.role === "user" && entry.text.includes("original request link"),
      );
      if (!source) throw new Error("The Dream snapshot is missing the actual source message");
      const citations = [{ threadId: source.threadId, messageId: source.messageId }];
      const decided = userTask.includes('"id":"project-handoffs","revision":2');
      const suggestions = decided
        ? []
        : [
            {
              memoryId: "project-handoffs",
              expectedRevision: 1,
              title: "Project handoffs",
              body: "Include the original request link when handing work to its project.",
              kind: "decision",
              reason: "The project owner requested source links.",
              sources: citations,
            },
            {
              memoryId: "fax",
              expectedRevision: 1,
              retire: true,
              reason: "The maintainer removed the fax service.",
              sources: citations,
            },
            {
              memoryId: "say-what-was-checked",
              expectedRevision: 0,
              title: "Say what was checked",
              body: "When Main says something works, say what was checked and what was observed.",
              kind: "lesson",
              reason:
                "One exchange suggests Main’s verification reports could be clearer. The user should decide if this belongs in future reports.",
              sources: citations,
            },
          ];
      const housekeeping = decided
        ? []
        : [
            {
              action: "merge",
              mergeIds: [{ memoryId: "release-day-copy", expectedRevision: 2 }],
              memoryId: "release-day",
              expectedRevision: 1,
              title: "Release day",
              body: "Releases run on Fridays.",
              reason: "Archive the duplicate. The original includes every source.",
            },
          ];
      const catalog = await mcp("tools/list", {}, 2);
      const incomplete = connection.server[permission] !== "approve";
      if (
        !catalog.tools.some(
          (tool) => tool.name === "t3_dream_submit" && tool.annotations?.readOnlyHint === false,
        )
      ) {
        throw new Error("Dream must disclose that submission can change memory.");
      }
      if (catalog.tools.length !== 1) {
        throw new Error("The Dream MCP catalog must expose only submission.");
      }
      const denied = await mcp(
        "tools/call",
        { name: "t3_thread_read", arguments: { threadId: source.threadId } },
        4,
      ).then(
        () => false,
        (error) => /not found|unknown tool/i.test(error.message),
      );
      if (!denied)
        throw new Error("Dream could read a conversation outside its retained excerpts.");
      if (incomplete) {
        const id = NodeCrypto.randomUUID();
        const consent = await new Promise((resolve) => {
          consentReplies.set(id, resolve);
          send({
            id,
            method: "mcpServer/elicitation/request",
            params: {
              threadId,
              turnId: turn.id,
              serverName: "t3-code-direct",
              mode: "form",
              message: 'Allow the t3-code-direct MCP server to run tool "t3_dream_submit"?',
              requestedSchema: { type: "object", properties: {} },
            },
          });
        });
        if (consent?.action !== "cancel") {
          throw new Error("Dream must stop when the provider requires consent.");
        }
      } else {
        await mcp(
          "tools/call",
          {
            name: "t3_dream_submit",
            arguments: { suggestions, housekeeping, reviewedIds: ["project-handoffs"] },
          },
          3,
        );
      }
      const plan = {
        type: "plan",
        id: NodeCrypto.randomUUID(),
        text: "Review the project handoff agreement.",
      };
      send({
        method: "item/started",
        params: { threadId, turnId: turn.id, item: plan, startedAtMs: Date.now() },
      });
      send({
        method: "item/completed",
        params: { threadId, turnId: turn.id, item: plan, completedAtMs: Date.now() },
      });
      reply = incomplete
        ? "I could not submit this Dream review because the provider requires consent."
        : "Finished reviewing the project evidence.";
    } else if (userTask.trim() === "The next review should end without submitting a result.") {
      reply = "Ready for the next review.";
    } else if (userTask.trim() === "Go ahead.") {
      if (
        !text.includes("Include the original request link when handing work to its project.") ||
        text.includes("Fax a copy on Fridays.")
      ) {
        throw new Error("The follow-up did not receive the current handoff policy.");
      }
      reply = "I’ll include the original request link in the handoff.";
    } else {
      const commandId = userTask.includes("without submitting")
        ? "review-without-submission"
        : userTask.includes("again")
          ? "review-after-decisions"
          : "review-project-handoffs";
      const request = {
        name: "t3_dream_start",
        arguments: { projectId: process.env.DREAM_PROJECT_ID, commandId },
      };
      await mcp("tools/call", request, 2);
      await mcp("tools/call", request, 3);
      reply = "I requested the project review.";
    }
    const item = { type: "agentMessage", id: NodeCrypto.randomUUID(), text: reply };
    send({
      method: "item/started",
      params: { threadId, turnId: turn.id, item, startedAtMs: Date.now() },
    });
    send({
      method: "item/completed",
      params: { threadId, turnId: turn.id, item, completedAtMs: Date.now() },
    });
    send({
      method: "turn/completed",
      params: { threadId, turn: { ...turn, status: "completed" } },
    });
  } catch (error) {
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          ...turn,
          status: "failed",
          error: { message: String(error.message), additionalDetails: null, codexErrorInfo: null },
        },
      },
    });
  }
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === undefined) continue;
  if (!method) {
    const finishConsent = consentReplies.get(id);
    if (finishConsent) {
      consentReplies.delete(id);
      finishConsent(result);
    }
    continue;
  }
  if (method === "thread/start" || method === "thread/resume") {
    const threadId = params.threadId ?? NodeCrypto.randomUUID();
    const server = params.config?.["mcp_servers.t3-code"] ?? threads.get(threadId)?.server;
    const thread = { ...response("thread/start").thread, id: threadId, cwd: params.cwd };
    const directKey = "mcp_servers.t3-code-direct";
    const directFields = Object.fromEntries(
      Object.entries(params.config ?? {})
        .filter(([key]) => key.startsWith(directKey + "."))
        .map(([key, value]) => [key.slice(directKey.length + 1), value]),
    );
    const direct =
      Object.keys(directFields).length === 0
        ? (params.config?.[directKey] ?? threads.get(threadId)?.direct?.server)
        : {
            ...directFields,
            http_headers: Object.fromEntries(
              Object.entries(directFields)
                .filter(([key]) => key.startsWith("http_headers."))
                .map(([key, value]) => [key.slice("http_headers.".length), value]),
            ),
          };
    threads.set(threadId, { server, thread, direct: { server: direct } });
    send({ id, result: { ...response("thread/start"), thread } });
  } else if (method === "config/read") {
    send({ id, result: { config: { mcp_servers: {} }, origins: {} } });
  } else if (method === "account/read") {
    send({ id, result: { account: null, requiresOpenaiAuth: false } });
  } else if (method === "thread/unsubscribe") {
    send({ id, result: { status: "unsubscribed" } });
  } else if (method === "skills/list") {
    send({ id, result: { data: [] } });
  } else if (method === "model/list") {
    send({ id, result: { data: [], nextCursor: null } });
  } else if (method === "turn/start") {
    const turn = { ...response(method).turn, id: NodeCrypto.randomUUID() };
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn } });
    setImmediate(() => respond(params.input, turn, params.threadId, params));
  } else {
    send({
      id,
      result:
        method === "thread/read"
          ? { thread: threads.get(params.threadId)?.thread }
          : (response(method) ?? {}),
    });
  }
}
