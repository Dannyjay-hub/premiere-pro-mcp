import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type State = Map<string, unknown>;
const request = new AsyncLocalStorage<State>();

/** One registry per HTTP listener. Keys come only from the authenticated
 * subject allowlist or the single operator credential, never client headers. */
export class HttpPreviews {
  private readonly callers = new Map<string, State>();

  run<T>(identity: string, handle: () => T): T {
    let state = this.callers.get(identity);
    if (!state) {
      state = new Map();
      this.callers.set(identity, state);
    }
    return request.run(state, handle);
  }
}

/** Keep only the state, never a request's composition handlers or bridge. */
export function previewState<T>(key: string, create: () => T): T {
  const state = request.getStore();
  if (!state) return create();
  if (!state.has(key)) state.set(key, create());
  return state.get(key) as T;
}

export function previewOwner(): string | undefined {
  return request.getStore() && previewState("owner", randomUUID);
}

/** Bound the previously uncapped ten-minute template queues on HTTP. */
export function reserveTemplatePreview<T extends { expiresAt: number }>(plans: Map<string, T>, now: () => number): void {
  if (!request.getStore()) return;
  const time = now();
  for (const [key, entry] of plans) if (entry.expiresAt <= time) plans.delete(key);
  if (plans.size >= 100) throw new Error("Too many pending template previews; wait for expiry");
}
