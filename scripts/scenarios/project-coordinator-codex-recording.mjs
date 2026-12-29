#!/usr/bin/env node
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { callMcp } from "./recorded-codex-mcp.mjs";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.200.0");
  process.exit(0);
}

const home = process.env.CODEX_HOME;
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
const recorded = (method) =>
  transcript.find((row) => row.label === method && row.frame.id)?.frame.result;
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const threads = new Map();
const questions = new Map();
const yieldingTurns = new Map();
const shipmentQuestion = "Should the shipment summary use kilograms or pounds?";
const model = "gpt-6.2-sol";

const requests = [
  {
    project: "Dispatch Desk",
    text: "For Dispatch Desk, check the packing list and write one shipment summary.",
    title: "Packing list and shipment summary",
    outcomes: ["Packing list check", "Shipment summary"],
    plan: "The packing list and summary are one deliverable.",
    workers: [
      [
        "Shipment summary",
        "Count the packing list and summarize the shipment.",
        "17 kg across 3 parcels.",
      ],
    ],
  },
  {
    project: "Dispatch Desk",
    text: "For Dispatch Desk, keep a selected checkout, restore clipped results, and add Inbox Undo.",
    title: "Checkout, results, and Inbox",
    outcomes: ["Checkout selection", "Result display", "Inbox Undo"],
    plan: "Checkout, result display, and Inbox Undo can ship independently.",
    workers: [
      [
        "Checkout selection",
        "Keep the selected checkout on handoff.",
        "The selected checkout is preserved.",
      ],
      [
        "Result display",
        "Restore the full result when its display is clipped.",
        "The full result is restored.",
      ],
      ["Inbox Undo", "Add Undo to Inbox dismissal.", "Undo restores the dismissed item."],
    ],
  },
  {
    project: "Field Notes",
    text: "For Field Notes, turn this week's site visits into one digest.",
    title: "Site visit digest",
    outcomes: ["Site visits covered", "Weekly digest"],
    plan: "One digest covers every site visit.",
    workers: [
      [
        "Weekly digest",
        "Summarize the site visit notes into a weekly digest.",
        "Four site visits summarized.",
      ],
    ],
  },
];
const statusQuestion = "How is the Dispatch Desk work going?";
const receipts = NodePath.join(home, "handoff-receipts.json");

async function waitForFile(name) {
  const file = NodePath.join(home, name);
  if (NodeFS.existsSync(file)) return;
  await new Promise((resolve, reject) => {
    const watcher = NodeFS.watch(home, received).on("error", reject);
    function received() {
      if (!NodeFS.existsSync(file)) return;
      watcher.close();
      resolve();
    }
    received();
  });
}

async function connectTools(connection) {
  if (!connection.session) {
    await callMcp(
      connection,
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "project-coordinator-scenario", version: "1" },
      },
      1,
    );
    await callMcp(connection, "notifications/initialized", {});
  }
  return async (name, args) => {
    const result = await callMcp(
      connection,
      "tools/call",
      { name, arguments: args },
      NodeCrypto.randomUUID(),
    );
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
}

async function confirmShipmentWorker(connection) {
  const [receipt] = JSON.parse(NodeFS.readFileSync(receipts, "utf8"));
  const tool = await connectTools(connection);
  const [title, task] = requests[0].workers[0];
  const worker = await tool("delegate_task", {
    title,
    task,
    taskType: "build",
    mode: "async",
    isolation: "shared",
    handoffMessageId: receipt.messageId,
    clientRequestId: "dispatch-desk-0-0",
  });
  if (!worker.childThreadId) throw Error("The question wake lost its handoff.");
  NodeFS.writeFileSync(NodePath.join(home, "question-worker"), worker.childThreadId);
}

function askUnits(threadId, turnId) {
  const id = NodeCrypto.randomUUID();
  return new Promise((resolve) => {
    questions.set(id, resolve);
    send({
      method: "item/tool/requestUserInput",
      id,
      params: {
        threadId,
        turnId,
        itemId: NodeCrypto.randomUUID(),
        questions: [
          {
            id: "units",
            header: "Shipment units",
            question: shipmentQuestion,
            isOther: false,
            isSecret: false,
            options: ["Use kilograms", "Use pounds"].map((label) => ({
              label,
              description: label,
            })),
          },
        ],
        isBlocking: true,
        autoResolutionMs: null,
      },
    });
  });
}

async function reply(params, turn) {
  const { threadId } = params;
  const connection = threads.get(threadId);
  const input = params.input.map((part) => part.text ?? "").join("\n");
  const prompt = input.split("User message:").at(-1).trim();
  const publish = (text, phase = "final_answer") => {
    const event = {
      threadId,
      turnId: turn.id,
      item: { type: "agentMessage", id: NodeCrypto.randomUUID(), text, phase },
    };
    send({ method: "item/started", params: { ...event, startedAtMs: Date.now() } });
    send({ method: "item/completed", params: { ...event, completedAtMs: Date.now() } });
  };
  try {
    const implementing = prompt.includes("PLEASE IMPLEMENT") && prompt.includes(requests[0].plan);
    const index = implementing ? 0 : requests.findIndex((request) => prompt.includes(request.text));
    const request = requests[index];
    const actualCwd = NodeFS.realpathSync(params.cwd ?? connection.thread.cwd);
    const workerRequest = requests.findIndex((item) =>
      item.workers.some(([, task]) => prompt.includes(task)),
    );
    if (workerRequest >= 0) {
      const worker = requests[workerRequest].workers.find(([, task]) => prompt.includes(task));
      NodeFS.writeFileSync(NodePath.join(home, `cwd-${worker[0]}`), actualCwd);
      if (workerRequest === 0) {
        const answer = await askUnits(threadId, turn.id);
        if (answer?.answers?.units?.answers?.[0] !== "Use kilograms") {
          throw Error("The worker did not receive the selected shipment units.");
        }
      }
      await waitForFile(`finish-${workerRequest}`);
      publish(worker[2]);
    } else if (
      prompt === requests[0].text ||
      prompt ===
        requests
          .slice(1)
          .map((item) => item.text)
          .join("\n\n")
    ) {
      const tool = await connectTools(connection);
      const { projects } = await tool("t3_project_list", {});
      const sent = index === 0 ? [] : JSON.parse(NodeFS.readFileSync(receipts, "utf8"));
      const replies = [];
      for (const job of index === 0 ? [requests[0]] : requests.slice(1)) {
        const project = projects.find((candidate) => candidate.title === job.project);
        if (!project) throw Error(`${job.project} is missing from the project list.`);
        const handoff = {
          projectId: project.id,
          task: `Original request: ${job.text}\nUse only the isolated sample. Verify each requested outcome.`,
          title: job.title,
          outcomes: job.outcomes.map((title) => ({ title, proof: "answer" })),
          taskType: "build",
        };
        const receipt = await tool("t3_project_handoff", handoff);
        const retry = await tool("t3_project_handoff", handoff);
        if (retry.threadId !== receipt.threadId || retry.messageId !== receipt.messageId) {
          throw Error("Retrying Main’s handoff created a different project request.");
        }
        sent.push(receipt);
        replies.push(`${job.project} accepted ${job.title}.\n\n${receipt.link}`);
      }
      NodeFS.writeFileSync(receipts, JSON.stringify(sent));
      publish(replies.join("\n\n"));
    } else if (index === 0 && !implementing) {
      const item = { type: "plan", id: NodeCrypto.randomUUID(), text: request.plan };
      const event = { threadId, turnId: turn.id, item };
      send({
        method: "item/plan/delta",
        params: { threadId, turnId: turn.id, itemId: item.id, delta: item.text },
      });
      send({ method: "item/started", params: { ...event, startedAtMs: Date.now() } });
      send({ method: "item/completed", params: { ...event, completedAtMs: Date.now() } });
    } else if (request) {
      if (!implementing) publish(request.plan, "commentary");
      await waitForFile(`launch-${index}`);
      const messageId = implementing
        ? JSON.parse(NodeFS.readFileSync(receipts, "utf8"))[0].messageId
        : /^Handoff message ID: (\S+)$/m.exec(prompt)?.[1];
      if (!messageId) throw Error("Main did not receive the coordinator's handoff message ID.");
      const tool = await connectTools(connection);
      const workers = [];
      // The scenario can release the split as soon as it sees the first worker, before its tool call returns.
      const finishSplitting = index === 1 ? waitForFile("finish-splitting-1") : undefined;
      for (const [workerIndex, [title, task]] of request.workers.entries()) {
        if (workerIndex === 1) await finishSplitting;
        const result = await tool("delegate_task", {
          title,
          task,
          taskType: "build",
          mode: "async",
          isolation: "shared",
          handoffMessageId: messageId,
          clientRequestId: `dispatch-desk-${index}-${workerIndex}`,
        });
        if (!result.taskId || !result.childThreadId) throw Error(`Worker ${title} did not start.`);
        workers.push(result.taskId);
        NodeFS.writeFileSync(NodePath.join(home, `task-${title}`), result.taskId);
      }
      await waitForFile(`idle-${index}`);
      if (index === 0) {
        const { tools } = await callMcp(connection, "tools/list", {}, NodeCrypto.randomUUID());
        const name = "t3_project_handoff_yield";
        const advertised = tools.some((candidate) => candidate.name === name);
        yieldingTurns.set(turn.id, { threadId, turn });
        try {
          await tool(name, { taskId: workers[0] });
        } catch (error) {
          if (advertised) throw error;
        }
        return;
      }
      publish("The workers are handling the request.", "commentary");
    } else if (
      prompt.startsWith("Delegated task ") &&
      prompt.includes("is blocked on a question")
    ) {
      await confirmShipmentWorker(connection);
      publish("The worker is waiting for the shipment units.", "commentary");
    } else if (prompt.startsWith("Delegated task ")) {
      const tool = await connectTools(connection);
      const finished = [...prompt.matchAll(/^Delegated task "([^"]+)" \[/gm)].map(
        ([, title]) => title,
      );
      const finishedRequest = requests.findIndex((item) =>
        item.workers.some(([title]) => finished.includes(title)),
      );
      if (finishedRequest < 0) throw Error("The completion wake did not identify a worker.");
      const owners = requests[finishedRequest].workers;
      for (const title of finished) {
        const taskId = NodeFS.readFileSync(NodePath.join(home, `task-${title}`), "utf8");
        const result = await tool("task_status", { taskId });
        if (result.status !== "completed" || !result.summary || !result.link) {
          throw Error(`Worker ${title} did not return a completed result and link.`);
        }
        NodeFS.writeFileSync(
          NodePath.join(home, `outcome-${title}`),
          `${result.summary}\n\n${result.link}`,
        );
      }
      const files = owners.map(([title]) => NodePath.join(home, `outcome-${title}`));
      if (files.every((file) => NodeFS.existsSync(file))) {
        const results = files.map((file) => NodeFS.readFileSync(file, "utf8"));
        const { project, title, outcomes } = requests[finishedRequest];
        const report = Object.fromEntries(
          outcomes.map((result, index) => [
            "answer" + (index + 1),
            { status: "done", result, evidence: (owners[index] ?? owners[0])[2] },
          ]),
        );
        await tool("t3_submit_output", { json: JSON.stringify(report) });
        publish(
          `${project} completed ${title}.\n\n${results.join("\n\n")}\n\nVerification complete.`,
        );
        const item = {
          type: "agentMessage",
          id: NodeCrypto.randomUUID(),
          text: "",
          phase: "final_answer",
        };
        send({ method: "item/started", params: { threadId, turnId: turn.id, item } });
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: turn.id, itemId: item.id, delta: "Checking the remaining" },
        });
      } else {
        publish("This worker finished. The other work is still running.");
      }
    } else if (prompt === statusQuestion) {
      const { threadId: coordinatorId } = JSON.parse(NodeFS.readFileSync(receipts, "utf8"))[1];
      const tool = await connectTools(connection);
      const { thread } = await tool("t3_thread_read", { threadId: coordinatorId });
      if (!thread.activeRunId) throw Error("The coordinator has no active work to report.");
      publish("Dispatch Desk is still working on the open request.");
    } else if (
      requests.some((item) => input.includes(`${item.project} completed`)) ||
      input.includes(shipmentQuestion)
    ) {
      publish("The project result is available above.");
    } else {
      throw Error("Unexpected provider turn: " + prompt.slice(-250));
    }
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
          error: { message: error.message, additionalDetails: null, codexErrorInfo: null },
        },
      },
    });
  }
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id !== undefined && method === undefined) {
    questions.get(id)?.(result);
    questions.delete(id);
    continue;
  }
  if (id === undefined || !method) continue;
  if (method === "thread/start" || method === "thread/resume") {
    const threadId = params.threadId ?? NodeCrypto.randomUUID();
    const template = recorded("thread/start");
    const selectedModel = params.model ?? threads.get(threadId)?.thread.model ?? model;
    const thread = {
      ...template.thread,
      model: selectedModel,
      id: threadId,
      cwd: params.cwd ?? threads.get(threadId)?.thread.cwd,
    };
    threads.set(threadId, {
      thread,
      server: params.config?.["mcp_servers.t3-code"] ?? threads.get(threadId)?.server,
    });
    send({ id, result: { ...template, model: selectedModel, thread } });
  } else if (method === "turn/start") {
    const turn = { ...recorded(method).turn, id: NodeCrypto.randomUUID() };
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn } });
    void reply(params, turn);
  } else if (method === "turn/interrupt") {
    const yielded = yieldingTurns.get(params.turnId);
    if (yielded?.threadId !== params.threadId) throw Error("Unexpected provider interrupt.");
    yieldingTurns.delete(params.turnId);
    send({ id, result: {} });
    send({
      method: "turn/completed",
      params: { threadId: yielded.threadId, turn: { ...yielded.turn, status: "interrupted" } },
    });
  } else if (method === "turn/steer") {
    send({ id, result: { turnId: params.expectedTurnId } });
    if (params.input.some((part) => part.text?.includes("is blocked on a question"))) {
      await confirmShipmentWorker(threads.get(params.threadId));
    }
  } else if (method === "account/rateLimits/read") {
    const primary = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, "session-window.json"), "utf8"),
    );
    send({
      id,
      result: {
        rateLimits: { limitId: "codex", planType: "pro", primary },
        rateLimitsByLimitId: null,
        rateLimitResetCredits: null,
        accountId: null,
      },
    });
  } else {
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
}
