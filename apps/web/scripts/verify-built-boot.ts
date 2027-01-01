// oxlint-disable effecttsgo/node-builtin-import -- plain Node script CI runs against the built client.
// Boots the built web client in headless Chromium and fails if it reaches showBootError.
// Source-level browser tests never run the production chunk graph, where boot breaks hide.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { chromium, type Request as BrowserRequest } from "playwright";

const distDir = NodeURL.fileURLToPath(new URL("../dist/", import.meta.url));
const origin = "http://t3-boot.test";
const timeoutMs = 60_000;

if (!NodeFS.existsSync(NodePath.join(distDir, "index.html"))) {
  console.error(`No web build at ${distDir}. Run the web build first.`);
  process.exit(1);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  // Serve dist with an SPA fallback; the client has no server here, so other requests fail fast.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
    const isAsset =
      file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (isAsset) return route.fulfill({ path: file });
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/")) {
      // A 503 makes the client retry for 15 seconds. This fixture never has a server.
      return route.fulfill({ status: 500 });
    }
    return route.fulfill({ path: NodePath.join(distDir, "index.html") });
  });

  await page.goto(`${origin}/`);
  // React replaces the static #boot-shell splash when it mounts; showBootError fills it instead.
  const settled = await page.waitForSelector("#root > :not(#boot-shell), #boot-error-reload", {
    timeout: timeoutMs,
  });

  if (await settled.evaluate((node) => node.id === "boot-error-reload")) {
    console.error("The built web client failed to boot:");
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log("The built web client booted and mounted React.");
  }

  // Break the real main chunk before React or automatic diagnostics can initialize.
  await page.route("**/assets/main-*.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: 'throw Error("private-checkout-name");',
    }),
  );
  const submissions: BrowserRequest[] = [];
  await page.route("**/*.ingest.us.sentry.io/**", (route) => {
    submissions.push(route.request());
    return route.fulfill({
      status: submissions.length === 1 ? 503 : 200,
      headers: { "Access-Control-Allow-Origin": "*" },
      body: "{}",
    });
  });
  await page.goto(origin);
  await page.getByText("More options if it keeps failing", { exact: true }).click();
  const report = page.getByRole("button", { name: "Report a bug", exact: true });
  await report.click();
  const description = page.getByLabel("What happened?");
  await description.fill("Discard this draft");
  await page.getByRole("button", { name: "Cancel" }).click();
  NodeAssert.equal(submissions.length, 0);

  await report.click();
  NodeAssert.equal(await description.inputValue(), "");
  const message = "The app stopped opening after an update.";
  await description.fill(message);
  const send = page.getByRole("button", { name: "Send report", exact: true });
  await send.click();
  await page.getByText("Couldn’t send the report. Your draft is still here.").waitFor();
  NodeAssert.equal(await description.inputValue(), message);
  NodeAssert.equal(submissions.length, 1);
  const readFeedback = (request: BrowserRequest) => {
    NodeAssert.equal(request.method(), "POST");
    NodeAssert.equal(new URL(request.url()).pathname, "/api/4512471138041856/envelope/");
    NodeAssert.equal(request.headers().referer, undefined);
    const body = request.postData() ?? "";
    const [header, item, event] = body
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    NodeAssert.match(header.event_id, /^[0-9a-f]{32}$/);
    NodeAssert.equal(event.event_id, header.event_id);
    NodeAssert.equal(item.type, "feedback");
    NodeAssert.equal(event.type, "feedback");
    return event.contexts.feedback;
  };
  NodeAssert.equal(readFeedback(submissions[0]!).message, message);
  NodeAssert.doesNotMatch(
    submissions[0]!.postData() ?? "",
    /private-checkout-name|t3-boot\.test|Discard this draft/,
  );
  await page.getByLabel("Include the error details shown above").check();
  await send.click();
  await page.getByText("Report sent.", { exact: true }).waitFor();
  NodeAssert.equal(submissions.length, 2);
  NodeAssert.match(readFeedback(submissions[1]!).message, /private-checkout-name/);
  console.log(
    "Startup feedback: cancel sent nothing, a failed send kept the draft, and retry sent the selected details.",
  );
} finally {
  await browser.close();
}
