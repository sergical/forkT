import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";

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
