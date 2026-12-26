import { assert, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { seededRandom } from "../../testkit/SeededRandom.ts";
import { toolPreview } from "./forkToolPreview.ts";

const RUNS = 200;
const item = (fields: object) => fields as OrchestrationV2TurnItem;

const credentialFiles = [
  ".env",
  ".env.local",
  ".env.production",
  ".ssh/id_ed25519",
  ".ssh/config",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  ".aws/config",
  ".git-credentials",
  "certs/server.pem",
  "id_rsa",
];
const folders = ["", "~/", "./", "../shared/", "/Users/dev/app/", "/srv/My Project/"];
const readers = ["cat", "head -n 20", "sed -n 1,5p", "grep -n URL", "less", "source"];
const readTools = ["Read", "read_file", "View", "mcp__filesystem__read_text_file"];
const pathFields = ["file_path", "path", "filePath", "uri"];

it("never previews a call that reads a credential file, whichever tool reads it", () => {
  const random = seededRandom(20261215);
  for (let run = 0; run < RUNS; run++) {
    const file = random.pick(folders) + random.pick(credentialFiles);
    const contents = `DATABASE_URL=postgres://app:hunter2-${run}@db/app`;
    const call = random.chance(0.5)
      ? { type: "command_execution", input: `${random.pick(readers)} ${file}`, output: contents }
      : {
          type: "dynamic_tool",
          toolName: random.pick(readTools),
          input: random.chance(0.5)
            ? { [random.pick(pathFields)]: file, limit: 200 }
            : { target: { [random.pick(pathFields)]: file } },
          output: random.chance(0.5) ? contents : { content: [{ type: "text", text: contents }] },
        };
    assert.isUndefined(toolPreview(item(call)), `run ${run}: ${JSON.stringify(call)}`);
  }
});

const credentialFields = [
  "password",
  "DB_PASS",
  "ADMIN_PIN",
  "apiKey",
  "api_key",
  "x-api-key",
  "Authorization",
  "access_token",
  "client_secret",
  "cookie",
  "private_key",
  "auth",
  "headers",
  "session",
  "signature",
];
const envNames = ["DB_PASS", "ADMIN_PIN", "API_KEY", "SECRET_TOKEN", "SMTP_PASSWORD"];
const plainFields = ["id", "name", "rows", "meta", "result", "items"];

it("never shows a value stored under a credential field, however the result wraps it", () => {
  const random = seededRandom(20261216);
  let shown = 0;
  for (let run = 0; run < RUNS; run++) {
    const secret = `hunter2-${run}-${random.int(1_000_000)}`;
    const visible = `café-${run}`;
    let nested: unknown = {
      [random.pick(credentialFields)]: random.chance(0.7) ? secret : { "X-Value": secret },
      count: random.int(50),
    };
    for (let depth = random.int(4); depth > 0; depth--) {
      const field = random.pick(plainFields);
      nested = random.chance(0.3) ? { [field]: [nested, depth] } : { [field]: nested };
    }
    const oversized = random.chance(0.15);
    const document = {
      project: visible,
      payload: nested,
      ...(oversized && { log: "lorem ipsum dolor ".repeat(4_000) }),
    };
    const dynamic = (input: unknown, output: unknown) => ({
      type: "dynamic_tool",
      toolName: "fetch_report",
      input,
      output,
    });
    const command = (output: string) => ({
      type: "command_execution",
      input: "node scripts/report.mjs",
      output,
    });
    const call = random.pick([
      () => dynamic(document, "ok"),
      () => dynamic({ limit: 3 }, document),
      () => dynamic({ limit: 3 }, { content: JSON.stringify(document) }),
      () => dynamic({ limit: 3 }, [{ type: "text", text: JSON.stringify(document, null, 2) }]),
      () => command(JSON.stringify(document)),
      () => command(`PORT=3000\n${random.pick(envNames)}=${secret}\nNODE_OPTIONS=--trace`),
    ])();
    const preview = JSON.stringify(toolPreview(item(call)) ?? {});
    assert.notInclude(preview, secret, `run ${run}: ${JSON.stringify(call).slice(0, 600)}`);
    if (preview.includes(visible)) shown += 1;
  }
  // Withholding every preview would also hide the secrets; most calls must still show their data.
  assert.isAbove(shown, RUNS / 2);
});
