import { OverlapRefusal } from './overlap.js';

/**
 * What a refused call's caller can do about it, so a program filing tickets decides from a class, not
 * by reading the message:
 * - invalid: one of this server's checks refused the arguments; the same call is refused again.
 * - conflict: the call collides with something already done; the same call is refused again. This
 *   server raises none today; a client's own guard (one ticket per thread) uses the kind.
 * - transient: Linear, the model API or the network failed; the same call may pass later.
 */
export type RefusalKind = 'invalid' | 'conflict' | 'transient';

/** A failure in something this server calls (Linear's API, the model API), not in the arguments. */
export class UpstreamError extends Error {}

/**
 * The kind of a thrown error. This server's checks throw a plain Error (or an OverlapRefusal); a
 * failure upstream is an UpstreamError, and a network failure surfaces as a TypeError from fetch.
 * Anything this server didn't raise itself is transient.
 */
export function refusalKind(error: unknown): RefusalKind {
  if (error instanceof OverlapRefusal) return 'invalid';
  if (error instanceof Error && Object.getPrototypeOf(error) === Error.prototype) return 'invalid';
  return 'transient';
}

/**
 * The text of a refused call: "Error [<kind>]: <message>", or "Error [invalid; overlap]: …" for an
 * overlap refusal, which a filer answers by checking again rather than by changing the draft. MCP
 * clients pass an error result's text on and drop its structured content, so the kind rides in this
 * fixed prefix.
 */
export function refusalText(error: unknown): string {
  const kind = refusalKind(error);
  const tag = error instanceof OverlapRefusal ? `${kind}; overlap` : kind;
  return `Error [${tag}]: ${error instanceof Error ? error.message : String(error)}`;
}
