/**
 * Discriminated return type of {@link startDynamoDBLocal}.
 * - `skip: true` — Docker unavailable; caller should skip tests.
 * - `skip: false` — a live DynamoDB Local container; `endpoint` is the
 *   URL to pass to the SDK, `name` is the container's, `stop()` tears it down.
 *   A process that ends without `stop()`, killed or not, takes its container with it.
 */
export type StartDynamoDBLocalResult = {skip: true; reason: string} | {skip: false; name: string; endpoint: string; port: number; stop: () => Promise<void>};

/**
 * Spawn the `amazon/dynamodb-local` Docker container on a random port.
 * Returns `{skip: true, reason}` when Docker is unavailable so tests
 * can short-circuit gracefully.
 */
export function startDynamoDBLocal(): Promise<StartDynamoDBLocalResult>;
