import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';

/**
 * Read a single page from a `Query` or `Scan`, pass it to `fn`, and return
 * next-page params (or `null` when exhausted).
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input.
 * @param fn Async callback invoked with the raw response page.
 * @returns Params to pass on the next call to continue paging, or `null` when the scan
 *   is exhausted (no `LastEvaluatedKey` in the last response).
 */
export function readList(
  client: DynamoDBDocumentClient,
  params: Record<string, unknown>,
  fn: (data: Record<string, unknown>) => Promise<void>
): Promise<Record<string, unknown> | null>;

/**
 * Read a single page and return `{nextParams, items}` — items for this page,
 * `nextParams` for a subsequent call, `null` when exhausted.
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input.
 * @returns `items` for this page, and `nextParams` to continue (or `null` when exhausted).
 */
export function readListGetItems(
  client: DynamoDBDocumentClient,
  params: Record<string, unknown>
): Promise<{nextParams: Record<string, unknown> | null; items: Record<string, unknown>[]}>;
