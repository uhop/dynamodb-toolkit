/**
 * Expand the `*keys` wildcard in a parsed `?fields=` list into the names of the
 * adapter's key fields. Duplicates are dropped, and the first-seen order is kept.
 *
 * Internal: shared by the `node:http` handler and the framework adapters.
 *
 * @param fields The list from `parseFields`.
 * @param keyFields The adapter's `keyFields`.
 * @returns The expanded list, or `fields` itself when it is empty.
 * @throws `Error` with `status: 400` / `code: 'BadFields'` for another wildcard.
 */
export function expandFields<T extends string[] | null | undefined>(fields: T, keyFields: {name: string}[]): T | string[];
