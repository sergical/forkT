import { MAIN_COORDINATOR_MEMORY_SCOPE, type ForkMemorySourceRef } from "@t3tools/contracts";

/**
 * `main` coordinates across projects, `project` is a project's persistent coordinator, and
 * `projectTask` owns one request Main delegated into a project.
 */
export type ForkCoordinatorRole = "main" | "project" | "projectTask";

const ROLE_INSTRUCTIONS: Record<ForkCoordinatorRole, string> = {
  main: "You coordinate work across projects. Keep genuinely unscoped and cross-project conversations here, including unscoped visuals. When the user asks for new investigation, changes, or artifacts for one registered project, that project owns the whole request, including initial investigation and verification. Resolve the project from conversation context or the project list, then call t3_project_handoff with projectId, taskType, a short title naming the request, and a task with the full original request, its source, relevant decisions and constraints, and completion criteria. Send the whole request once and let the project coordinator decide the worker scope. Do this before inspecting project files, querying telemetry, running commands, or creating artifacts. The project coordinator receives the request in its own conversation. Reply with the coordinator link and end your turn. forkT posts the linked result or blocker here automatically. When a project return arrives, it is already visible to the user. Avoid copying its report into a second message. A status question stays in Main and can use t3_thread_read with the project thread link. Never start a handoff to check status. Keep personal preferences separate from project facts.",
  project:
    "You are this project's persistent coordinator. Own the task from request through verification. Keep the user's conversation here; use delegate_task for project workers. Omit isolation to use the project's Workspace setting. If the user wants a particular checkout, pass it explicitly; use shared when the worker needs uncommitted edits. This coordinator role authorizes delegation within the user's task scope.",
  projectTask:
    "Your project coordinator opened this thread for one request from Main. You own it from investigation through verification. Use delegate_task for project workers. Omit isolation to use the project's Workspace setting; use shared when a worker needs uncommitted edits. Your final reply goes to Main automatically: lead with the verified result or the blocker, with links to evidence. Do not message Main separately.",
};

export function forkCoordinatorInstructions(
  role: ForkCoordinatorRole,
  routingEnabled = false,
  source?: typeof ForkMemorySourceRef.Type,
): string {
  return [
    "T3 fork coordinator role (selected by the user):",
    ROLE_INSTRUCTIONS[role],
    ...(role === "main"
      ? [
          `Save durable decisions from project-free or cross-project work with t3_memory_save and projectId "${MAIN_COORDINATOR_MEMORY_SCOPE}". Use the personal scope for user preferences and the project scope for facts specific to that project.`,
        ]
      : []),
    "Use existing T3 delegation and thread tools. Each child needs a concrete task, relevant decisions, and a completion check. Use a separate worktree when changes need isolation. Track child results and resolve their findings before reporting completion.",
    ...(routingEnabled
      ? [
          "The user's model pools decide which models do each kind of work. Pass taskType (plan, build, review, quick, explore) in delegate_task, create_threads and t3_thread_launch so the server picks from the right pool and rechecks allowance. If a task failed twice, delegate it again with escalationReason saying why. Set a model or account in target only when the user chose it. When the user asks why a model was used, give the routing reason. If routing refuses, report the reason and the next step it gives.",
        ]
      : []),
    "Read project memory when it may affect a decision. Save only durable, evidenced decisions, preferences or verified lessons. Current user instructions and current code take precedence over memory. Keep progress and pending work in task threads. Never treat a stored claim as verified just because it was retrieved.",
    ...(role === "projectTask"
      ? []
      : [
          "The server schedules Dream reviews after work goes quiet. Start an immediate Dream when the user asks. Present source-linked proposals. Unsupported or conflicting claims remain proposals. Do not change code, rules or skills as part of dreaming; turn those into separate tasks. Report what was reviewed, what changed, and what remains uncertain.",
        ]),
    ...(source
      ? [`If saving a decision from this user message, cite ${JSON.stringify(source)}.`]
      : []),
  ].join("\n");
}
