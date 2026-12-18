/**
 * Mass operations — three categories:
 *
 * 1. **Individual ops** on single items live on the Adapter (`get`, `put`,
 *    `post`, `patch`, `delete`, `clone`, `move`).
 * 2. **Bulk-individual ops** take N caller-supplied items or keys and batch
 *    them for efficiency. The caller defines the set; the helper returns a
 *    result aligned to that set. `readByKeys`, `writeItems`, `deleteByKeys`.
 * 3. **List ops** (read or consume) use `Query` / `Scan` — the database
 *    produces the set. Read-shaped: `readList`, `iterateList`,
 *    `paginateList`, `getTotal`. Consume-shaped: `deleteList`, `copyList`,
 *    `moveList` — walk pages and apply a per-item op.
 *
 * Naming follows the categories: "List" in a helper name means
 * DB-produces-set; bulk-individual helpers drop "List" because the caller
 * supplies the items. See `topics/bulk-individual-vs-list-operations.md` in
 * the knowledge vault for the design rationale.
 */

export {paginateList, type PaginateOptions, type PaginatedResult} from './paginate-list.js';
export {iterateList, iterateItems} from './iterate-list.js';
export {readList, readListGetItems} from './read-list.js';
export {readByKeys} from './read-by-keys.js';
export {writeItems} from './write-items.js';
export {deleteList, deleteByKeys} from './delete-list.js';
export {copyList} from './copy-list.js';
export {moveList} from './move-list.js';
export {getTotal} from './get-total.js';
export {mergeMapFn, type MapFn} from './map-fns.js';
export {encodeCursor, decodeCursor, type CursorPayload} from './cursor.js';
export {cursorList, type CursorListOptions, type CursorPage} from './cursor-list.js';

/**
 * Common option bag accepted by resumable mass operations (copy / move /
 * delete / edit list-variants). Each op ignores options that do not apply
 * to its write model.
 */
export interface MassOpOptions {
  /**
   * Write-if-absent — per-item `ConditionExpression: attribute_not_exists(<pk>)`.
   * Mutually exclusive with `ifExists`. When set, the op takes the per-item
   * `PutItem` path instead of `BatchWriteItem`.
   */
  ifNotExists?: boolean;
  /**
   * Write-if-present — per-item `ConditionExpression: attribute_exists(<pk>)`.
   * Mutually exclusive with `ifNotExists`.
   */
  ifExists?: boolean;
  /**
   * Soft cap on items processed in this call. When reached, the op returns
   * early with a `cursor` so the caller can resume. Defaults to unlimited.
   */
  maxItems?: number;
  /**
   * Opaque cursor from a prior call's `MassOpResult.cursor`. Resumes
   * where the previous call stopped.
   */
  resumeToken?: string;
}

/**
 * Reason classification for per-item mass-op failures. Unknown SDK errors
 * fall through to `'Unknown'`; the original SDK error is preserved on
 * `sdkError` so callers can inspect the underlying AWS error.
 */
export type MassOpFailureReason = 'ConditionalCheckFailed' | 'ValidationException' | 'ProvisionedThroughputExceeded' | 'Unknown';

/** A single item that failed during a mass op. */
export interface MassOpFailure {
  key: Record<string, unknown>;
  reason: MassOpFailureReason;
  details?: string;
  sdkError?: unknown;
}

/**
 * Version-conflict record — separated from the general `failed` bucket so
 * callers can distinguish optimistic-concurrency retries from other
 * `ConditionalCheckFailed` cases. Populated when `versionField` is
 * declared on the adapter (3.4.0).
 */
export interface MassOpConflict {
  key: Record<string, unknown>;
  reason: 'VersionConflict';
  sdkError?: unknown;
}

/**
 * Uniform return envelope for resumable mass operations. `cursor` is
 * present iff the op stopped before exhausting the input (either
 * `maxItems` was reached or throughput-limited).
 */
export interface MassOpResult {
  processed: number;
  skipped: number;
  failed: MassOpFailure[];
  conflicts: MassOpConflict[];
  cursor?: string;
}

import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';

export type {RetryOptions} from '../batch/backoff.js';

// Deprecated aliases — removed in a future minor (3.3.0 or 4.0.0).

/** @deprecated Use `readByKeys`. This alias is removed in a future minor. */
export function readListByKeys<T = Record<string, unknown>>(
  client: DynamoDBDocumentClient,
  tableName: string,
  keys: Record<string, unknown>[],
  params?: Record<string, unknown>
): Promise<(T | undefined)[]>;

/** @deprecated Use `readByKeys` (same behaviour, new name). Removed in a future minor. */
export function readOrderedListByKeys<T = Record<string, unknown>>(
  client: DynamoDBDocumentClient,
  tableName: string,
  keys: Record<string, unknown>[],
  params?: Record<string, unknown>
): Promise<(T | undefined)[]>;

/** @deprecated Use `deleteByKeys`. This alias is removed in a future minor. */
export function deleteListByKeys(client: DynamoDBDocumentClient, tableName: string, keys: Record<string, unknown>[]): Promise<number>;

/** @deprecated Use `writeItems` (same behaviour, new name — bulk-individual write, not a list op). Removed in a future minor. */
export function writeList(
  client: DynamoDBDocumentClient,
  tableName: string,
  items: Record<string, unknown>[],
  mapFn?: (item: Record<string, unknown>) => Record<string, unknown>
): Promise<number>;
