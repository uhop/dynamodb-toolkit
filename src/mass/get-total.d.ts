import type {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';

/**
 * Count items matching a `Query` / `Scan` via `Select: 'COUNT'` pagination.
 * Traverses every page — O(result size).
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input.
 * @returns Total number of matches across all pages (post-filter when `FilterExpression` is set).
 */
export function getTotal(client: DynamoDBDocumentClient, params: Record<string, unknown>): Promise<number>;
