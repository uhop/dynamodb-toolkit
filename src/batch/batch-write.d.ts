import type {BatchWriteCommandInput, DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import type {RetryOptions} from './backoff.js';

/**
 * Internal. One `BatchWriteItem` (25 writes at most), retried with backoff until
 * `UnprocessedItems` is empty. Throws when the attempts or the delays run out.
 *
 * @param client The DynamoDB DocumentClient.
 * @param requestItems Request map keyed by table name.
 * @param retry Retry policy override. Default: 8 attempts.
 */
export function batchWrite(
  client: DynamoDBDocumentClient,
  requestItems: NonNullable<BatchWriteCommandInput['RequestItems']>,
  retry?: RetryOptions
): Promise<void>;
