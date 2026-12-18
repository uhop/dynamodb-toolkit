import type {MassWireOptions} from '../parsers/parse-mass-options.js';

/**
 * Build the options a mass route passes to `deleteListByParams` /
 * `cloneListByParams` / `moveListByParams`: the scope in `listOptions`
 * (`filter`, `search`, `fields`) with `?max-items` / `?resume`.
 *
 * Internal: shared by the `node:http` handler and the framework adapters.
 *
 * @param query String-coerced query map.
 * @param listOptions The route's list options, from `buildListOptions`.
 * @returns Options for the adapter's mass list methods.
 * @throws `Error` with `status: 400` / `code: 'BadSearch'` when `?search` is
 *   present and blank: the operation would run unscoped.
 */
export function buildMassOptions<T extends {search?: string}>(query: Record<string, string>, listOptions: T): T & MassWireOptions;
