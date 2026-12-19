import type {MassOpConflict, MassOpFailure, MassOpResult} from '../../mass/index.js';

/** Wire body for a mass-operation response. */
export interface MassResultBody {
  /** Items successfully processed. */
  processed: number;
  /** Items skipped (condition semantics — e.g. `ifNotExists` re-rejects). Present only when non-zero. */
  skipped?: number;
  /** Per-item failures, without `sdkError`. Present only when non-empty. */
  failed?: Omit<MassOpFailure, 'sdkError'>[];
  /** Per-item conflicts, without `sdkError`. Present only when non-empty. */
  conflicts?: Omit<MassOpConflict, 'sdkError'>[];
  /** Opaque resume token — present when the op stopped at `max-items`. Pass back via `?resume=`. */
  cursor?: string;
}

/**
 * Build the wire body for a mass-operation result. Additive over the
 * historical `{processed: N}` shape: `skipped` / `failed` / `conflicts` /
 * `cursor` appear only when present. The `sdkError` of an entry is left out: it
 * carries request IDs and other internals of the AWS SDK.
 *
 * @param r A mass-op result (`{processed}` at minimum).
 * @returns The response body.
 */
export function buildMassResult(r: Partial<MassOpResult> | {processed: number}): MassResultBody;
