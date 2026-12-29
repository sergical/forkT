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
const model = "gpt-6.2-sol";
const verifyWeight = `node -e "require('node:fs').readFileSync('weight.txt')"`;

/** Resolves once the scenario has put the file in place. */
async function arrival(directory, name) {
  const file = NodePath.join(directory, name);
  if (NodeFS.existsSync(file)) return file;
  await new Promise((resolve, reject) => {
    const watcher = NodeFS.watch(directory, (_event, changed) => {
      if (changed === name) received();
    }).on("error", reject);
    function received() {
      watcher.close();
      resolve();
    }
    if (NodeFS.existsSync(file)) received();
  });
  return file;
}

async function manifest(cwd) {
  // The shipment arrives atomically after the scenario observes exhaustion in the server.
  const file = await arrival(cwd, "packing-list.json");
  const weights = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  return weights.length + " parcels weigh " + weights.reduce((sum, kg) => sum + kg, 0) + " kg.";
}

async function initialize(connection) {
  if (connection.session) return;
  await callMcp(
    connection,
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "warehouse", version: "1" },
    },
    1,
  );
  await callMcp(connection, "notifications/initialized", {});
}

async function reply(params, turn) {
  const { threadId } = params;
  const connection = threads.get(threadId);
  const input = params.input.map((part) => part.text ?? "").join("\n");
  const prompt = input.split("User message:").at(-1);
  const submit = async (value) => {
    await initialize(connection);
    await callMcp(
      connection,
      "tools/call",
      {
        name: "t3_submit_output",
        arguments: { json: JSON.stringify(value) },
      },
      8,
    );
  };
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
    NodeFS.appendFileSync(
      NodePath.join(home, "turns.ndjson"),
      JSON.stringify({ threadId, turnId: turn.id, prompt }) + "\n",
    );
    // A worker started with its handoff wakes the coordinator, which gets the request then.
    const reviewing =
      prompt.trimStart().startsWith("Delegated task ") && input.includes("Handoff message ID:");
    const handoff = prompt.trim() === "Hand off the packing list check to Warehouse.";
    const checks = prompt.trim() === "Check the dock and the seals in Warehouse.";
    if (
      checks ||
      handoff ||
      prompt.trim() === "Ask Warehouse to check the incoming packing list."
    ) {
      await initialize(connection);
      const tool = async (name, args, id) => {
        const result = await callMcp(connection, "tools/call", { name, arguments: args }, id);
        return result.structuredContent ?? JSON.parse(result.content[0].text);
      };
      const { projects } = await tool("t3_project_list", {}, 2);
      const project = projects.find((p) => p.title === "Warehouse");
      if (!project) throw Error("Warehouse is missing from Main's list of projects.");
      if (checks) {
        const check = (task) => ({ projectId: project.id, task, title: task, taskType: "review" });
        const sealsCheck = {
          ...check("Check the crate seals."),
          outcomes: [
            { title: "Seal count", proof: "check" },
            { title: "Signed log", proof: "check" },
          ],
        };
        const dockCheck = {
          ...check("Check the loading dock."),
          outcomes: [
            { title: "Dock access", proof: "check" },
            { title: "Dock log", proof: "check" },
          ],
        };
        const recordCheck = {
          ...check("Record the seals."),
          taskType: "build",
          outcomes: [{ title: "Seal record", proof: "edit" }],
        };
        const { projects: results } = await tool(
          "t3_project_handoff_batch",
          {
            projects: [
              dockCheck,
              { ...check("Check the manifest."), projectId: "missing-project" },
              sealsCheck,
              recordCheck,
            ],
          },
          3,
        );
        const [{ receipt: dock }, missing, { receipt: seals }, { receipt: record }] = results;
        const retry = await tool("t3_project_handoff", sealsCheck, 4);
        if (
          !missing.error ||
          !dock?.messageId ||
          !seals?.messageId ||
          !record?.messageId ||
          dock.messageId === seals.messageId ||
          seals.messageId !== retry.messageId
        )
          throw Error("Missing or duplicated Warehouse check.");
        publish("Checking dock and seals.");
      } else {
        const handoffInput = {
          projectId: project.id,
          task: "Weigh the parcels in the incoming packing list. Include the packing guide link.",
          title: "Packing list",
          outcomes: [
            { title: "Parcel total", proof: "answer" },
            { title: "Write the weight", proof: "edit" },
            { title: "Check the weight file", proof: "check" },
          ],
          taskType: "build",
        };
        const receipt = handoff
          ? await tool("t3_project_handoff", handoffInput, 3)
          : await tool(
              "delegate_task",
              {
                task: "Weigh the parcels in the incoming packing list.",
                title: "Packing list",
                target: { projectId: project.id },
              },
              3,
            );
        if (handoff) {
          const replay = await tool("t3_project_handoff", handoffInput, 4);
          if (receipt.threadId === undefined || receipt.threadId !== replay.threadId)
            throw Error("Project handoff did not replay: " + JSON.stringify({ receipt, replay }));
        }
        NodeFS.writeFileSync(NodePath.join(home, "dispatch.json"), JSON.stringify(receipt));
        publish(
          handoff
            ? `Warehouse is checking the shipment.\n\n${receipt.link}`
            : "Warehouse is checking the shipment.",
        );
      }
    } else if (prompt.trim() === "Count the open bays.") {
      publish("Counting the bays.", "commentary");
      await arrival(home, "bays-counted");
      publish("Nine bays are open.");
    } else if (prompt.includes("You own this request.")) {
      publish("Checked in Warehouse.");
    } else if (reviewing && prompt.includes("Check the loading dock.")) {
      await submit({
        check1: { status: "blocked", result: "Bay 4 is locked.", evidence: "" },
        check2: { status: "incomplete", result: "No dock log.", evidence: "" },
      });
      publish("Bay 4 is locked.");
    } else if (reviewing && prompt.includes("Check the crate seals.")) {
      await submit({
        check1: { status: "done", result: "Six seals verified.", evidence: "node count.mjs" },
        check2: { status: "done", result: "The log is signed.", evidence: "" },
      });
      // Ends without a written reply, so the submission is the only report.
    } else if (prompt.includes("Check the missing evidence for this handoff once.")) {
      if (prompt.includes("Write the weight")) {
        await submit({
          edit2: {
            status: "done",
            result: "Saved the weight.",
            file: "weight.txt",
            evidence: verifyWeight,
          },
        });
        publish("Weight check supplied.");
      } else {
        await initialize(connection);
        const denied = await callMcp(
          connection,
          "tools/call",
          { name: "t3_project_list", arguments: {} },
          7,
        ).then(
          () => false,
          () => true,
        );
        if (denied) NodeFS.writeFileSync(NodePath.join(home, "evidence-only"), "");
        await submit({
          edit1: { status: "blocked", result: "The seal log is locked.", file: "", evidence: "" },
        });
        throw Error("The verifier disconnected.");
      }
    } else if (reviewing && prompt.includes("Record the seals.")) {
      await submit({
        edit1: { status: "done", result: "Recorded the seals.", file: "seals.txt", evidence: "" },
      });
      publish("The seal record is saved.");
    } else if (
      prompt.includes("Bay 4 is locked.") ||
      prompt.includes("Six seals verified.") ||
      prompt.includes("Recorded the seals.")
    ) {
      const submitted = /t3_thread_wait with runId "([^"]+)"/.exec(prompt);
      if (submitted && prompt.includes("Six seals verified.")) {
        await initialize(connection);
        const projectThread = /with threadId "([^"]+)"/.exec(prompt)[1];
        const report = await callMcp(
          connection,
          "tools/call",
          {
            name: "t3_thread_wait",
            arguments: { threadId: projectThread, runId: submitted[1] },
          },
          9,
        );
        NodeFS.writeFileSync(NodePath.join(home, "seals-report"), JSON.stringify(report));
      }
      publish(
        input.includes("Bay 4 is locked.") &&
          input.includes("No dock log.") &&
          input.includes("Six seals verified.") &&
          input.includes("Recorded the seals.") &&
          input.includes("Check the dock and the seals in Warehouse.") &&
          !input.includes("3 parcels weigh 17 kg.")
          ? "Warehouse is blocked at bay 4. The seals are counted and the seal record is unverified."
          : "One check is back.",
      );
    } else if (prompt.includes("Handoff message ID:") && prompt.includes("Weigh the parcels")) {
      await initialize(connection);
      const response = await callMcp(
        connection,
        "tools/call",
        {
          name: "delegate_task",
          arguments: {
            title: "Packing list",
            task: "Weigh the parcels in the incoming packing list.",
            taskType: "build",
            isolation: "shared",
            handoffMessageId: /^Handoff message ID: (\S+)$/m.exec(prompt)?.[1],
            clientRequestId: "warehouse-packing-list",
          },
        },
        2,
      );
      const handoffWorker = response.structuredContent ?? JSON.parse(response.content[0].text);
      if (!handoffWorker.childThreadId) throw Error("The packing list worker did not start.");
      publish("I started the packing list worker.");
    } else if (
      prompt.trimStart().startsWith("Delegated task ") &&
      prompt.includes("3 parcels weigh 17 kg.")
    ) {
      const report = "3 parcels weigh 17 kg.";
      await submit({
        answer1: { status: "done", result: "Packing list weighed.", evidence: report },
        edit2: { status: "done", result: "Saved the weight.", file: "", evidence: verifyWeight },
        check3: { status: "done", result: "The weight file is readable.", evidence: verifyWeight },
      });

      // Codex can leave a final-answer stream open when a replacement stops
      // mid-link. The adapter flushes the draft when the turn ends.
      publish(
        `${report}\n\n**Packed and checked.** See the [packing guide](https://example.com/packing-guide).`,
      );
      const draftId = NodeCrypto.randomUUID();
      send({
        method: "item/started",
        params: {
          threadId,
          turnId: turn.id,
          item: { type: "agentMessage", id: draftId, text: "", phase: "final_answer" },
          startedAtMs: Date.now() + 1,
        },
      });
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId: turn.id,
          itemId: draftId,
          delta: "See the [packing guide](https://example.com/packing",
        },
      });
    } else if (prompt.includes("Weigh the parcels in the incoming packing list.")) {
      publish("Waiting for the packing list.", "commentary");
      const report = await manifest(params.cwd ?? connection.thread.cwd);
      if (prompt.includes("Include the packing guide link.")) {
        // Codex can leave a final-answer stream open when a replacement stops
        // mid-link. The adapter flushes the draft when the turn ends.
        publish(
          `${report}\n\n**Packed and checked.** See the [packing guide](https://example.com/packing-guide).`,
        );
        const draftId = NodeCrypto.randomUUID();
        send({
          method: "item/started",
          params: {
            threadId,
            turnId: turn.id,
            item: { type: "agentMessage", id: draftId, text: "", phase: "final_answer" },
            startedAtMs: Date.now() + 1,
          },
        });
        send({
          method: "item/agentMessage/delta",
          params: {
            threadId,
            turnId: turn.id,
            itemId: draftId,
            delta: "See the [packing guide](https://example.com/packing",
          },
        });
      } else {
        const cwd = params.cwd ?? connection.thread.cwd;
        const path = NodePath.join(cwd, "weight.txt");
        NodeFS.writeFileSync(path, report);
        const completed = (fields) => {
          const item = { ...fields, id: NodeCrypto.randomUUID(), status: "inProgress" };
          const event = { threadId, turnId: turn.id, item };
          send({ method: "item/started", params: { ...event, startedAtMs: Date.now() } });
          send({
            method: "item/completed",
            params: { ...event, item: { ...item, status: "completed" }, completedAtMs: Date.now() },
          });
        };
        completed({ type: "fileChange", changes: [{ path, kind: { type: "add" }, diff: report }] });
        publish(report);
      }
    } else if (prompt.includes("3 parcels weigh 17 kg.") && !prompt.includes("Record shipment")) {
      publish("Request: Packing list. Warehouse weighed the shipment.");
    } else if (prompt.trim() === "Confirm that Main is available again.") {
      publish("Main is available again.");
    } else if (prompt.trim().startsWith("Record shipment reference ")) {
      publish("Recorded " + prompt.trim().slice("Record shipment reference ".length));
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
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) continue;
  if (method === "thread/start" || method === "thread/resume") {
    const threadId = params.threadId ?? NodeCrypto.randomUUID();
    const template = recorded("thread/start");
    const thread = {
      ...template.thread,
      id: threadId,
      cwd: params.cwd ?? threads.get(threadId)?.thread.cwd,
    };
    threads.set(threadId, {
      thread,
      server: params.config?.["mcp_servers.t3-code"] ?? threads.get(threadId)?.server,
    });
    send({ id, result: { ...template, thread } });
  } else if (method === "turn/start") {
    const turn = { ...recorded(method).turn, id: NodeCrypto.randomUUID() };
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn } });
    void reply(params, turn);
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
