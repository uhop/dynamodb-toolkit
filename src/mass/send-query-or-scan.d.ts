import type {DynamoDBDocumentClient, QueryCommandOutput, ScanCommandOutput} from '@aws-sdk/lib-dynamodb';

/**
 * Internal. Send one `Query` when `params` has a `KeyConditionExpression`, one
 * `Scan` otherwise.
 *
 * @param client The DynamoDB DocumentClient.
 * @param params DynamoDB `Query` / `Scan` input.
 * @returns The raw SDK response page.
 */
export function sendQueryOrScan(client: DynamoDBDocumentClient, params: Record<string, unknown>): Promise<QueryCommandOutput | ScanCommandOutput>;
