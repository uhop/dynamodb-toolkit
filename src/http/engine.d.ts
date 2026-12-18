import type {Adapter} from '../adapter/adapter.js';
import type {RestPolicy, RestPolicyOverrides} from '../rest-core/policy.js';

/** What a port builds for each request. */
export interface EngineContext {
  /** HTTP method. `HEAD` is served as `GET`, and the port drops the body. */
  method: string;
  /** Pathname relative to the adapter's mount. */
  path: string;
  /** Flat query map. */
  query: Record<string, string>;
  /** Reads a request header by its lower-case name. */
  header: (name: string) => string | null | undefined;
  /** Reads and parses the JSON body, with the port's reader and size cap. Returns the body or a promise of it. */
  getBody: () => unknown;
  /** Builds a pagination link from the request's URL. */
  urlBuilder: (page: {offset: number; limit: number}) => string;
  /** Merged into the `exampleFromContext` bag: `framework`, and the framework's request. */
  extra?: Record<string, unknown>;
}

/** A response that no framework has touched. The port renders it. */
export type EngineResult = {
  status: number;
  headers?: Record<string, string>;
} & (
  | {type: 'json'; body: unknown}
  | {type: 'text'; contentType: string; body: string}
  | {type: 'empty'}
  /** `error` is the thrown value, for a port that forwards it. */
  | {type: 'error'; body: unknown; error: unknown}
);

/** The options that every port passes through. */
export interface EngineOptions {
  policy?: RestPolicyOverrides;
  sortableIndices?: Record<string, string>;
  keyFromPath?: (rawKey: string, adapter: Adapter<Record<string, unknown>>) => Record<string, unknown>;
  exampleFromContext?: (
    context: {query: Record<string, string>; body: unknown; adapter: Adapter<Record<string, unknown>>} & Record<string, unknown>
  ) => Record<string, unknown>;
}

export interface Engine {
  /** Resolves to `null` when the path matches no route: the port decides what a miss means. */
  dispatch(ctx: EngineContext): Promise<EngineResult | null>;
  /** The result for a thrown value, with the policy's status and body. */
  error(err: unknown): EngineResult;
  /** The 405 result. `Allow` names the methods of `handlers`, and is empty without them. */
  methodNotAllowed(handlers?: Record<string, unknown>): EngineResult;
  /** The policy merged with the defaults. */
  policy: RestPolicy;
}

/**
 * Internal. The REST routes shared by the `node:http` handler and the framework
 * adapters. Each of them is the public API, not this module.
 *
 * @param adapter Target Adapter.
 * @param options Policy, sortable indices, key and example extractors.
 */
export function createEngine(adapter: Adapter<Record<string, unknown>>, options?: EngineOptions): Engine;
