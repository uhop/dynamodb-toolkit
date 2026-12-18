import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import type {RetryOptions} from '../batch/backoff.js';

/**
 * Copy items matching a `Query` / `Scan` back into the same table, optionally
 * transformed by `mapFn`.
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input. The target table is taken from `params.TableName`.
 * @param mapFn Transform applied to each fetched item before writing the copy.
 * @param retry Retry policy override for the underlying batch writes.
 * @returns Count of copies written to the target table.
 */
export function copyList(
  client: DynamoDBDocumentClient,
  params: Record<string, unknown>,
  mapFn?: (item: Record<string, unknown>) => Record<string, unknown>,
  retry?: RetryOptions
): Promise<number>;
