import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import type {RetryOptions} from '../batch/backoff.js';

/**
 * Delete items matching a `Query` / `Scan`. Reads pages, extracts each item's
 * key via `keyFn`, and batch-deletes.
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input (must include key projection).
 * @param keyFn Extracts the key from each fetched item. Default: identity.
 * @param retry Retry policy override for the underlying batch writes.
 * @returns Count of items DynamoDB removed (sum across every chunked `BatchWriteItem` call).
 */
export function deleteList(
  client: DynamoDBDocumentClient,
  params: Record<string, unknown>,
  keyFn?: (item: Record<string, unknown>) => Record<string, unknown>,
  retry?: RetryOptions
): Promise<number>;

/**
 * Batch-delete a known list of keys. The caller supplies the identities;
 * DynamoDB-side deletes are idempotent (missing items succeed).
 *
 * @param client The DynamoDB DocumentClient.
 * @param tableName Target table.
 * @param keys Keys to delete.
 * @param retry Retry policy override for the underlying batch writes.
 * @returns Count of delete operations DynamoDB accepted.
 */
export function deleteByKeys(client: DynamoDBDocumentClient, tableName: string, keys: Record<string, unknown>[], retry?: RetryOptions): Promise<number>;
