import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-react-compiler-try-bailout", {
  filename: "fixture.tsx",
});

// Each invalid case is the code a forkT fix commit removed; the valid case after it is the fix.
describe("t3code/no-react-compiler-try-bailout", () => {
  rule.invalid(
    "reports finally in a component's async handler (639220f958e, before)",
    `export function T3ProviderImport() {
      const [busy, setBusy] = useState(false);
      const submit = async () => {
        setBusy(true);
        try {
          if (await providers.run()) setImported(true);
        } finally {
          setBusy(false);
        }
      };
      return <button disabled={busy} onClick={submit} />;
    }`,
  );

  rule.valid(
    "allows cleanup after the await (639220f958e, after)",
    `export function T3ProviderImport() {
      const [busy, setBusy] = useState(false);
      const submit = async () => {
        setBusy(true);
        const result = await providers.run();
        setBusy(false);
        if (result) setImported(true);
      };
      return <button disabled={busy} onClick={submit} />;
    }`,
  );

  rule.invalid(
    "reports finally in a hook's handler (27f75dbd3ba, before)",
    `export function usePendingThreadRequests(input) {
      const respond = useRespond();
      const onRespondToApproval = async (requestId) => {
        let success = false;
        try {
          const result = await respond(requestId);
          success = result._tag === "Success";
          return result;
        } finally {
          finish(success);
        }
      };
      return onRespondToApproval;
    }`,
  );

  rule.valid(
    "allows catch that cleans up and rethrows (27f75dbd3ba, after)",
    `export function usePendingThreadRequests(input) {
      const respond = useRespond();
      const onRespondToApproval = async (requestId) => {
        try {
          const result = await respond(requestId);
          finish(result._tag === "Success");
          return result;
        } catch (error) {
          finish(false);
          throw error;
        }
      };
      return onRespondToApproval;
    }`,
  );

  rule.invalid(
    "reports throw inside try in a component",
    `export const Row = memo(function Row() {
      const save = async () => {
        try {
          if (!ready) throw new Error("not ready");
        } catch {
          reset();
        }
      };
      return <button onClick={save} />;
    });`,
  );

  rule.valid(
    "allows finally in a plain function",
    `export async function importFolders(folders) {
      try {
        for (const folder of folders) await create(folder);
      } finally {
        release();
      }
    }`,
  );
});
