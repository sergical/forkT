import { useParams } from "@tanstack/react-router";

import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../threadRoutes";

export function useThreadRouteTarget(): ThreadRouteTarget | null {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const threadId = useParams({ strict: false, select: (params) => params.threadId });
  const draftId = useParams({ strict: false, select: (params) => params.draftId });
  return resolveThreadRouteTarget({ environmentId, threadId, draftId });
}
