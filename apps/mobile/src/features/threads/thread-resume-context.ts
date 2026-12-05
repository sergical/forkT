import type { RunId } from "@t3tools/contracts";
import { createContext } from "react";

export const ThreadResumeContext = createContext<{
  runId: RunId;
  retry: () => Promise<void>;
} | null>(null);
