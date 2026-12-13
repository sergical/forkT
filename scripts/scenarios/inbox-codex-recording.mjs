import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

const entries = NodeFS.readFileSync(process.env.INBOX_PLAN_RECORDING, "utf8")
  .trim()
  .split("\n")
  .map(JSON.parse);
const inbound = entries.filter((entry) => entry.type === "emit_inbound");
const response = (label) =>
  inbound.find((entry) => entry.label === label && entry.frame.id)?.frame.result;
const threadStart = response("thread/start");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
let ordinal = 0;
const pendingApprovals = new Map();

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.200.0");
  process.exit(0);
}
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params, result: reply } = JSON.parse(line);
  if (!method && pendingApprovals.has(id)) {
    const { threadId, turn, cwd, publish, appAccess } = pendingApprovals.get(id);
    pendingApprovals.delete(id);
    const accepted = reply?.decision === "accept";
    if (appAccess) {
      NodeFS.appendFileSync(
        cwd + "/app-access-receipt.ndjson",
        JSON.stringify({ id, reply }) + "\n",
      );
      if ([...pendingApprovals.values()].some((request) => request.turn === turn)) continue;
    } else
      NodeFS.appendFileSync(
        cwd + "/approval-receipt.txt",
        (accepted ? "Approved" : "Declined") + "\n",
      );
    publish({
      type: "agentMessage",
      id: turn.id + "-receipt",
      text: "Worker received the decision.",
    });
    send({
      method: "turn/completed",
      params: { threadId, turn: { ...turn, status: "completed" } },
    });
    continue;
  }
  if (id === undefined) continue;
  if (method === "thread/start" || method === "thread/resume" || method === "thread/read") {
    const thread = {
      ...threadStart.thread,
      id: params.threadId ?? NodeCrypto.randomUUID(),
      cwd: params.cwd ?? threadStart.thread.cwd,
    };
    send({ id, result: method === "thread/read" ? { thread } : { ...threadStart, thread } });
    continue;
  }
  if (method === "turn/start") {
    const threadId = params.threadId;
    ordinal += 1;
    const turnId = "inbox-replay-" + process.pid + "-" + ordinal;
    const turn = { ...response("turn/start").turn, id: turnId };
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId, turn } });
    const publish = (item) => {
      const payload = { threadId, turnId, item };
      send({ method: "item/started", params: { ...payload, startedAtMs: Date.now() } });
      send({ method: "item/completed", params: { ...payload, completedAtMs: Date.now() } });
    };
    const prompt = JSON.stringify(params.input);
    if (prompt.includes("Request app access approval")) {
      const nearbyThread = prompt.match(/Nearby thread: ([a-zA-Z0-9:_-]+)/)?.[1];
      if (nearbyThread) {
        send({
          method: "item/started",
          params: {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: {
              type: "mcpToolCall",
              id: turnId + "-read-activity",
              server: "t3-code",
              tool: "t3_thread_read",
              arguments: { threadId: nearbyThread, limit: 1 },
              status: "inProgress",
            },
          },
        });
      }
      for (const index of [1, 2]) {
        const id = turnId + "-read-" + index;
        pendingApprovals.set(id, { threadId, turn, cwd: params.cwd, publish, appAccess: true });
        send({
          id,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId,
            serverName: "t3-code",
            mode: "form",
            message: 'Allow the t3-code MCP server to run tool "t3_thread_read"?',
            requestedSchema: {
              type: "object",
              properties: {
                persist: { type: "string", enum: ["once", "session", "always"], default: "once" },
              },
            },
          },
        });
      }
      continue;
    } else if (prompt.includes("Request command approval")) {
      const approval = inbound.find(
        ({ frame }) => frame.method === "item/commandExecution/requestApproval",
      ).frame;
      const longCommand = Array.from(
        { length: 14 },
        (_, index) => `printf '%s\\n' phase-${index + 1}`,
      ).join(" && ");
      const id = turnId + "-approval";
      pendingApprovals.set(id, { threadId, turn, cwd: params.cwd, publish });
      send({
        ...approval,
        id,
        params: {
          ...approval.params,
          threadId,
          turnId,
          itemId: turnId + "-command",
          command: prompt.includes("long command") ? longCommand : "pwd",
          cwd: params.cwd,
          reason: prompt.includes("long command")
            ? "Print the fourteen verification phases."
            : "Show the current command folder.",
          commandActions: [],
        },
      });
      continue;
    } else if (prompt.includes("Propose a plan.")) {
      const plan = inbound.find(
        ({ frame }) => frame.method === "item/completed" && frame.params.item.type === "plan",
      ).frame.params.item;
      const itemId = turnId + "-plan";
      send({
        method: "item/plan/delta",
        params: { threadId, turnId, itemId, delta: plan.text },
      });
      publish({ ...plan, id: itemId });
    } else if (prompt.includes("PLEASE IMPLEMENT")) {
      const counter = process.env.INBOX_CHECK_COUNTER;
      if (counter) NodeFS.appendFileSync(counter, "started\n");
      const text = NodeChildProcess.execFileSync(process.execPath, ["--check", process.argv[1]]);
      publish({
        type: "agentMessage",
        id: turnId + "-review",
        text: "Fixture syntax check passed." + text,
        delivery: "async",
        questions: [{ title: "Accept the checked result?", options: ["Accept", "Revise"] }],
      });
    } else {
      publish({
        type: "agentMessage",
        id: turnId + "-reply",
        text: "Recorded response: " + params.input.map((item) => item.text ?? "").join(" "),
      });
    }
    send({
      method: "turn/completed",
      params: { threadId, turn: { ...turn, status: "completed" } },
    });
    continue;
  }
  const result =
    method === "model/list" || method === "skills/list"
      ? { data: [], nextCursor: null }
      : method === "account/read"
        ? { account: null, requiresOpenaiAuth: false }
        : (response(method) ?? {});
  send({ id, result });
}
