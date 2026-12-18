import type {BatchGetCommandInput, DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import type {RetryOptions} from './backoff.js';

/**
 * Internal. One `BatchGetItem` (100 keys at most), retried with backoff until
 * `UnprocessedKeys` is empty.
 *
 * @param client The DynamoDB DocumentClient.
 * @param requestItems Request map keyed by table name.
 * @param retry Retry policy override. Default: 8 attempts.
 * @returns The items found, by table name, in no order. Throws when the
 *   attempts or the delays run out.
 */
export function batchGet(
  client: DynamoDBDocumentClient,
  requestItems: NonNullable<BatchGetCommandInput['RequestItems']>,
  retry?: RetryOptions
): Promise<Record<string, Record<string, unknown>[]>>;
