import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import type {RetryOptions} from '../batch/backoff.js';

/**
 * Move items matching a `Query` / `Scan` — put the transformed copy, then
 * delete the original. Paired 12 puts + 12 deletes per `BatchWrite` chunk
 * (24 ≤ 25 batch-write limit).
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input.
 * @param mapFn Transform applied to each fetched item before writing.
 * @param keyFn Extracts the original key from each fetched item (for the delete leg).
 * @param retry Retry policy override for the underlying batch writes.
 * @returns Sum of puts + deletes DynamoDB accepted — roughly double the item count
 *   when the move succeeds on every item.
 */
export function moveList(
  client: DynamoDBDocumentClient,
  params: Record<string, unknown>,
  mapFn?: (item: Record<string, unknown>) => Record<string, unknown>,
  keyFn?: (item: Record<string, unknown>) => Record<string, unknown>,
  retry?: RetryOptions
): Promise<number>;
