import { useEffect } from "react";
import { create } from "zustand";

const NONE: ReadonlySet<string> = new Set();

/** The threads the sidebar's project folders list right now, by scoped thread key. */
export const useSidebarListedThreads = create(() => ({ keys: NONE }));

export function usePublishSidebarListedThreads(keys: ReadonlyArray<string>) {
  const signature = keys.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the chat, outside this tree, what the sidebar shows
  useEffect(() => {
    useSidebarListedThreads.setState({ keys: new Set(signature.split("\n")) });
    return () => useSidebarListedThreads.setState({ keys: NONE });
  }, [signature]);
}
