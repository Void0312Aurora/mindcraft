// One vocabulary for domain DTOs and the authority-owned collaboration graph.
// Action completion is not a Task state: world verification completes a Task.
export const TASK_STATES = Object.freeze(['draft', 'ready', 'assigned', 'running', 'blocked', 'failed', 'verified', 'cancelled']);
