import { type OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderToolCallIdentity } from "@t3tools/provider-core/server/ProviderHost";
import type * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ServerConfig } from "../config.ts";
import { scrubFeedbackText } from "@t3tools/shared/telemetryScrub";

const REDACTED = "[redacted]";
const LIMIT = 1_500;
const sensitive =
  /password|passwd|passphrase|secret|credential|cookie|authorization|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|token|bearer|(?:^|[^a-z])(?:pass|pin)(?:$|[^a-z])|(?:^|[^a-z])auth(?:$|[^a-z])|\bkey[\s"\x27:=]+/iu;
const privateSource =
  /\.(?:env|ssh|npmrc|netrc|pypirc|pgpass|aws|git-credentials|pem)\b|\bid_(?:rsa|ed25519)\b|printenv|find-(?:generic|internet)-password|\b(?:op|env)\b/iu;
const privateField =
  /^(?:key|auth|headers?|env(?:ironment)?|attachments?|images?|data|base64|messages?|transcript|reasoning|thinking|prompt|session|signature)$/iu;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function preview(value: unknown) {
  if (value == null) return undefined;
  let remaining = LIMIT;
  let nodes = 64;
  const cleanText = (text: string) => {
    const scrubbed = scrubFeedbackText(text, [], remaining);
    remaining -= scrubbed.text.length;
    return scrubbed.cut ? scrubbed.text + "…" : scrubbed.text;
  };
  const clean = (part: unknown, depth: number): unknown => {
    if (--nodes < 0 || depth > 7 || remaining <= 0) return "…";
    if (typeof part === "string") {
      // MCP results often wrap another JSON document in a text field.
      if (/^\s*[[{]/u.test(part)) {
        if (part.length > 65_536) return REDACTED;
        const decoded = decodeJson(part);
        if (Option.isSome(decoded)) return clean(decoded.value, depth + 1);
      }
      const head = part.slice(0, LIMIT * 4);
      if (sensitive.test(head) || /-----BEGIN |\bBasic\s+\S+|[a-z0-9+/]{80}/iu.test(head))
        return REDACTED;
      return cleanText(part);
    }
    if (!part || typeof part !== "object") return part;
    if (Array.isArray(part)) {
      const result: unknown[] = [];
      for (const entry of part) {
        if (nodes <= 0 || remaining <= 0) {
          result.push("…");
          break;
        }
        result.push(clean(entry, depth + 1));
      }
      return result;
    }
    const result: [string, unknown][] = [];
    for (const key in part) {
      if (!Object.hasOwn(part, key)) continue;
      if (nodes <= 0 || remaining <= 0) {
        result.push(["…", "…"]);
        break;
      }
      const field = cleanText(key);
      if (sensitive.test(key) || privateField.test(key)) {
        result.push([field, REDACTED]);
        nodes--;
      } else {
        result.push([field, clean((part as Record<string, unknown>)[key], depth + 1)]);
      }
    }
    return Object.fromEntries(result);
  };
  const encoded = JSON.stringify(clean(value, 0));
  return encoded.length <= 2_000
    ? encoded
    : JSON.stringify({ preview: encoded.slice(0, LIMIT) + "…" });
}

export function toolPreview(item: OrchestrationV2TurnItem) {
  switch (item.type) {
    case "command_execution":
      if (sensitive.test(item.input) || privateSource.test(item.input)) return undefined;
      return { input: preview({ command: item.input }), output: preview(item.output) };
    case "dynamic_tool":
      if (
        !item.toolName ||
        sensitive.test(item.toolName) ||
        /(?:^|_)(?:login|sign_in)(?:_|$)/iu.test(item.toolName)
      )
        return undefined;
      if (privateSource.test(JSON.stringify(item.input))) return undefined;
      return { input: preview(item.input), output: preview(item.output) };
    case "file_change":
      return {
        input: preview({ fileName: item.fileName }),
        output: preview({ additions: item.additions, deletions: item.deletions }),
      };
    case "web_search":
      return { input: preview(item.patterns), output: preview(item.results) };
    case "file_search":
      return { input: preview(item.pattern), output: preview(item.results) };
    default:
      return undefined;
  }
}

type ForkSentry = NonNullable<ServerConfig["Service"]["forkSentry"]>;
export type ToolCall = {
  input: string | undefined;
  output: string | undefined;
  nativeResultBytes?: number;
};
const encode = (input: unknown, output: unknown): ToolCall => ({
  input: JSON.stringify(input),
  output: typeof output === "string" ? output : JSON.stringify(output),
});

function fullToolCall(item: OrchestrationV2TurnItem) {
  switch (item.type) {
    case "dynamic_tool":
      return encode(item.input, item.output);
    case "command_execution":
      return encode({ command: item.input }, item.output);
    case "file_change": {
      const { fileName, oldStr, newStr, additions, deletions, diffStr, changes } = item;
      return encode({ fileName, oldStr, newStr }, { additions, deletions, diffStr, changes });
    }
    case "web_search":
      return encode(item.patterns, item.results);
    case "file_search":
      return encode(item.pattern, item.results);
    case "subagent":
      return encode({ prompt: item.prompt }, item.result ?? undefined);
    default:
      return undefined;
  }
}

// Adapters can discard parts of a result (e.g. the MCP text copy) before the event commits.
// Keep those calls in memory only, scoped to this server, until tracing sees the committed item.
export const TOOL_BUFFER_BYTES = 32 * 1024 * 1024;
const nativeCalls = new WeakMap<ForkSentry, Map<string, ToolCall>>();
const callKey = (item: ProviderToolCallIdentity) =>
  JSON.stringify([item.threadId, item.runId, item.providerTurnId, item.id]);

export function recordNativeToolCall(
  config: ForkSentry | undefined,
  item: ProviderToolCallIdentity,
  input: unknown,
  output: unknown,
) {
  if (
    config?.desktopTools !== "full" ||
    !item.runId ||
    !item.completedAt ||
    !item.providerTurnId ||
    item.toolNonExecutionKind !== undefined
  )
    return;
  let calls = nativeCalls.get(config);
  if (!calls) {
    calls = new Map();
    nativeCalls.set(config, calls);
  }
  const key = callKey(item);
  calls.delete(key);
  let call: ToolCall;
  try {
    call = encode(input, output);
  } catch {
    // A native SDK value may not be JSON. Use the projected item and let the turn finish.
    return;
  }
  let bytes = toolCallBytes(call);
  if (bytes > TOOL_BUFFER_BYTES) return;
  for (const entry of calls.values()) bytes += toolCallBytes(entry);
  for (const [id, oldest] of calls) {
    if (calls.size < 64 && bytes <= TOOL_BUFFER_BYTES) break;
    bytes -= toolCallBytes(oldest);
    calls.delete(id);
  }
  if (call.output !== undefined) call.nativeResultBytes = Buffer.byteLength(call.output);
  calls.set(key, call);
}

export function takeToolCall(config: ForkSentry, item: OrchestrationV2TurnItem) {
  const calls = nativeCalls.get(config);
  const key = callKey(item);
  const native = calls?.get(key);
  calls?.delete(key);
  return native ?? fullToolCall(item);
}

export const toolCallBytes = (call: ToolCall) =>
  Buffer.byteLength(call.input ?? "") +
  (call.nativeResultBytes ?? Buffer.byteLength(call.output ?? ""));

type EncodeTraces = OtlpSerialization.OtlpSerialization["Service"]["traces"];

// Relay limits a span to 10 MiB and the OTLP request to 12 MiB. Drop only as many
// tool bodies as needed to keep an oversized batch from losing unrelated spans.
export const fitToolCalls =
  (encodeTraces: EncodeTraces): EncodeTraces =>
  (data) => {
    const body = encodeTraces(data);
    if (body._tag !== "Uint8Array") return body;
    let excess = body.contentLength - 10 * 1024 * 1024;
    if (excess <= 0) return body;
    const calls = [];
    for (const resource of data.resourceSpans) {
      for (const scope of resource.scopeSpans) {
        for (const span of scope.spans) {
          const fields = span.attributes.filter(
            (a) => a.key === "gen_ai.tool.call.arguments" || a.key === "gen_ai.tool.call.result",
          );
          if (!fields.length) continue;
          const bytes = fields.reduce(
            (sum, a) => sum + Buffer.byteLength(a.value.stringValue ?? ""),
            0,
          );
          calls.push({ fields, bytes, span });
        }
      }
    }
    for (const { fields, bytes, span } of calls.sort((a, b) => b.bytes - a.bytes)) {
      for (const field of fields) span.attributes.splice(span.attributes.indexOf(field), 1);
      span.attributes.push({
        key: "t3.tool.content_omitted",
        value: { stringValue: "batch_size_limit" },
      });
      excess -= bytes - 128;
      if (excess <= 0) break;
    }
    return encodeTraces(data);
  };
