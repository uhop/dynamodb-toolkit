// @ts-self-types="./engine.d.ts"
// Neutral-result REST engine shared by the node:http handler and the framework
// adapters ("ports").
// Handlers return {type: 'json' | 'text' | 'empty' | 'error', status, body?,
// contentType?, headers?, error?} and never touch a socket — each port
// translates results to its framework's response surface and owns the
// framework quirks (Express headersSent → next, Koa null-body coercion,
// fetch onMiss, Lambda result envelopes, node:http HEAD). Internal module: not
// a public subpath; the public API is each port's index.js/.d.ts.

import {
  parsePatch,
  parseNames,
  parseFields,
  parseFlag,
  parseSort,
  parseCursor,
  buildEnvelope,
  buildMassResult,
  paginationLinks,
  mergePolicy,
  mapErrorStatus,
  buildListOptions,
  resolveSort,
  validateWriteBody
} from '../rest-core/index.js';
import {buildMassOptions} from '../rest-core/builders/build-mass-options.js';
import {expandFields} from '../rest-core/builders/expand-fields.js';
import {matchRoute} from '../handler/match-route.js';

const json = (status, body, headers = undefined) => ({type: 'json', status, body, headers});
const empty = (status = 204, headers = undefined) => ({type: 'empty', status, headers});

const allowOf = handlers =>
  Object.keys(handlers)
    .flatMap(method => (method === 'GET' ? ['GET', 'HEAD'] : method))
    .concat('OPTIONS')
    .join(', ');

// If-None-Match compares weakly (RFC 9110, 13.1.2).
const matchesTag = (header, etag) => header === '*' || header.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag);

// In a transaction that `checkConsistency` made, the write itself is the last action.
const isWriteRefused = err =>
  err?.name === 'ConditionalCheckFailedException' ||
  (err?.name === 'TransactionCanceledException' && err.CancellationReasons?.at(-1)?.Code === 'ConditionalCheckFailed');

const preconditionFailed = (message, cause = undefined) => Object.assign(new Error(message, {cause}), {status: 412, code: 'PreconditionFailed'});

// JSONL rendering: one item per line, no envelope. Page metadata that has no
// line to live on rides response headers (x-cursor).
const ndjson = result => {
  const out = {
    type: 'text',
    status: 200,
    contentType: 'application/x-ndjson; charset=utf-8',
    body: result.data.map(item => JSON.stringify(item) + '\n').join('')
  };
  if (result.cursor) out.headers = {'x-cursor': result.cursor};
  return out;
};

const overlayOf = body => (body && typeof body === 'object' && !Array.isArray(body) ? body : {});

export const createEngine = (adapter, options = {}) => {
  const policy = mergePolicy(options.policy);
  const keyFromPath = options.keyFromPath || ((rawKey, adp) => ({[adp.keyFields[0].name]: rawKey}));
  const exampleFromContext = options.exampleFromContext || (() => ({}));
  const {versionField} = adapter;

  const error = err => ({
    type: 'error',
    status: err?.status && err.status >= 400 && err.status < 600 ? err.status : mapErrorStatus(err, policy.statusCodes),
    body: policy.errorBody(err),
    error: err
  });

  // A policy can map a miss to a status that takes no body, such as 204.
  const miss = () => {
    const status = policy.statusCodes.miss;
    return status < 400 ? empty(status) : error(Object.assign(new Error('Item not found'), {status, code: 'NotFound'}));
  };

  const listOptionsOf = query => {
    const opts = buildListOptions(query, policy);
    if (opts.fields) opts.fields = expandFields(opts.fields, adapter.keyFields);
    const sort = parseSort(query.sort);
    return sort ? {...opts, sort: sort.field} : opts;
  };

  // With no `sortableIndices`, the adapter picks the index from `opts.sort`.
  const sortOf = query =>
    options.sortableIndices ? resolveSort(query, options.sortableIndices) : {index: undefined, descending: parseSort(query.sort)?.direction === 'desc'};

  const makeExample = (ctx, body) => exampleFromContext({query: ctx.query, body, adapter, ...ctx.extra});

  // --- collection-level handlers ---

  const handleGetAll = async ctx => {
    /** @type {import('../index.js').ListOptions} */
    const opts = listOptionsOf(ctx.query);
    const {index, descending} = sortOf(ctx.query);
    if (descending) opts.descending = true;
    const example = makeExample(ctx, null);

    const format = ctx.query.format;
    if (format !== undefined && format !== 'json' && format !== 'jsonl') {
      return error(
        Object.assign(new Error(`Unknown 'format' value '${format}'. Supported: json, jsonl.`), {
          status: 400,
          code: 'BadFormat'
        })
      );
    }
    const jsonl = format === 'jsonl';
    if (jsonl) opts.needTotal = false; // dump mode — skip the COUNT pass

    // Cursor mode: `?cursor` present (empty = first page). Native
    // LastEvaluatedKey paging — no offset, no total, no prev/next links;
    // the envelope's `cursor` is the next-page token.
    if ('cursor' in ctx.query) {
      const cursor = parseCursor(ctx.query.cursor);
      if (cursor) opts.cursor = cursor;
      const result = await adapter.getPage(opts, example, index);
      if (jsonl) return ndjson(result);
      return json(200, buildEnvelope(result, {keys: policy.envelope}));
    }

    const result = await adapter.getList(opts, example, index);
    if (jsonl) return ndjson(result);

    const links = paginationLinks(result.offset, result.limit, result.total, ctx.urlBuilder);
    const envelopeOpts = {keys: policy.envelope};
    if (links.prev || links.next) envelopeOpts.links = links;
    return json(200, buildEnvelope(result, envelopeOpts));
  };

  const handlePost = async ctx => {
    const body = validateWriteBody(await ctx.getBody());
    await adapter.post(body);
    return empty();
  };

  // A mass write to every row must be explicit.
  const isUnscoped = (opts, example, query) => !opts.filter && !opts.search && !(example && Object.keys(example).length) && !parseFlag(query.confirm);

  const handlePatchAll = async ctx => {
    const body = /** @type {Record<string, unknown>} */ (validateWriteBody(await ctx.getBody()));
    const {patch, options: patchOptions} = parsePatch(body, {metaPrefix: policy.metaPrefix});
    const opts = listOptionsOf(ctx.query);
    const {index} = sortOf(ctx.query);
    const example = makeExample(ctx, body);
    const massOpts = buildMassOptions(ctx.query, opts);
    if (isUnscoped(opts, example, ctx.query)) {
      return error(
        Object.assign(new Error("Unscoped mass patch requires '?confirm=true' (or a filter / search scope)"), {
          status: 400,
          code: 'UnscopedMassPatch'
        })
      );
    }
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.patchListByParams(params, patch, {...massOpts, ...patchOptions});
    return json(200, buildMassResult(r));
  };

  const handleDeleteAll = async ctx => {
    const opts = listOptionsOf(ctx.query);
    const {index} = sortOf(ctx.query);
    const example = makeExample(ctx, null);
    if (policy.confirmMassDelete && isUnscoped(opts, example, ctx.query)) {
      return error(
        Object.assign(new Error("Unscoped mass delete requires '?confirm=true' (or a filter / search scope)"), {
          status: 400,
          code: 'UnscopedMassDelete'
        })
      );
    }
    const massOpts = buildMassOptions(ctx.query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.deleteListByParams(params, massOpts);
    return json(200, buildMassResult(r));
  };

  // --- /-by-keys handlers (route + `keys` param; `-by-names` / `names` are legacy aliases) ---

  const namesOf = query => parseNames(query.keys ?? query.names);

  const handleGetByNames = async ctx => {
    const names = namesOf(ctx.query);
    const fields = parseFields(ctx.query.fields);
    const consistent = parseFlag(ctx.query.consistent);
    const keys = names.map(name => keyFromPath(name, adapter));
    const items = await adapter.getByKeys(keys, fields, {consistent});
    return json(200, items);
  };

  const handleDeleteByNames = async ctx => {
    const namesQ = namesOf(ctx.query);
    let names = namesQ;
    if (!names.length) {
      const body = await ctx.getBody();
      if (Array.isArray(body)) names = body.map(s => String(s));
    }
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.deleteByKeys(keys);
    return json(200, buildMassResult(r));
  };

  const handleCloneByNames = async ctx => {
    const namesQ = namesOf(ctx.query);
    const body = await ctx.getBody();
    let names = namesQ;
    if (!names.length && Array.isArray(body)) names = body.map(s => String(s));
    const overlay = overlayOf(body);
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.cloneByKeys(keys, item => ({...item, ...overlay}));
    return json(200, buildMassResult(r));
  };

  const handleMoveByNames = async ctx => {
    const namesQ = namesOf(ctx.query);
    const body = await ctx.getBody();
    let names = namesQ;
    if (!names.length && Array.isArray(body)) names = body.map(s => String(s));
    const overlay = overlayOf(body);
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.moveByKeys(keys, item => ({...item, ...overlay}));
    return json(200, buildMassResult(r));
  };

  const handleLoad = async ctx => {
    const body = await ctx.getBody();
    if (!Array.isArray(body)) {
      return error(Object.assign(new Error('Body must be an array of items'), {status: 400, code: 'BadLoadBody'}));
    }
    const r = await adapter.putItems(body);
    return json(200, buildMassResult(r));
  };

  const handleCloneAll = async ctx => {
    const body = await ctx.getBody();
    const overlay = overlayOf(body);
    const opts = listOptionsOf(ctx.query);
    const {index} = sortOf(ctx.query);
    const example = makeExample(ctx, body);
    const massOpts = buildMassOptions(ctx.query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.cloneListByParams(params, item => ({...item, ...overlay}), massOpts);
    return json(200, buildMassResult(r));
  };

  const handleMoveAll = async ctx => {
    const body = await ctx.getBody();
    const overlay = overlayOf(body);
    const opts = listOptionsOf(ctx.query);
    const {index} = sortOf(ctx.query);
    const example = makeExample(ctx, body);
    const massOpts = buildMassOptions(ctx.query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.moveListByParams(params, item => ({...item, ...overlay}), massOpts);
    return json(200, buildMassResult(r));
  };

  // --- item-level handlers ---

  // The write options that hold a write to its If-Match, or null without one.
  // `exists` is explicit: the adapter's own version condition lets an absent item pass.
  const ifMatchOf = ctx => {
    const header = versionField && ctx.header('if-match');
    if (!header) return null;
    const conditions = [{path: adapter.keyFields[0].name, op: 'exists'}];
    if (header === '*') return {conditions};
    const tag = /^"(\d+)"$/.exec(header);
    if (!tag) throw preconditionFailed("'If-Match' takes '*' or one ETag that this API sent");
    return {conditions, expectedVersion: Number(tag[1])};
  };

  const finishWrite = async (write, isConditional) => {
    try {
      await write;
    } catch (err) {
      throw isConditional && isWriteRefused(err) ? preconditionFailed('The item does not meet the precondition', err) : err;
    }
    return empty();
  };

  const handleItemGet = async (ctx, key) => {
    const fields = parseFields(ctx.query.fields);
    const consistent = parseFlag(ctx.query.consistent);
    const addVersion = !!versionField && !!fields && !fields.includes(versionField);
    const item = await adapter.getByKey(key, addVersion ? [...fields, versionField] : fields, {consistent});
    if (item === undefined) return miss();

    const version = versionField ? item[versionField] : undefined;
    if (version === undefined) return json(200, item);
    if (addVersion) delete item[versionField];

    const etag = `"${version}"`;
    const known = ctx.header('if-none-match');
    return known && matchesTag(known, etag) ? empty(304, {etag}) : json(200, item, {etag});
  };

  const handleItemPut = async (ctx, key) => {
    const body = /** @type {Record<string, unknown>} */ (validateWriteBody(await ctx.getBody()));
    const merged = {...body, ...key};
    const ifMatch = ifMatchOf(ctx);
    const createOnly = ctx.header('if-none-match') === '*';
    if (createOnly && ifMatch) throw preconditionFailed("'If-Match' and 'If-None-Match: *' can't both hold");
    if (createOnly) return finishWrite(adapter.post(merged), true);
    if (ifMatch) {
      const {conditions, expectedVersion} = ifMatch;
      if (expectedVersion !== undefined) merged[versionField] = expectedVersion;
      return finishWrite(adapter.put(merged, {conditions}), true);
    }
    return finishWrite(adapter.put(merged, {force: parseFlag(ctx.query.force)}), false);
  };

  const handleItemPatch = async (ctx, key) => {
    const body = /** @type {Record<string, unknown>} */ (validateWriteBody(await ctx.getBody()));
    const {patch, options: patchOptions} = parsePatch(body, {metaPrefix: policy.metaPrefix});
    const ifMatch = ifMatchOf(ctx);
    return finishWrite(adapter.patch(key, patch, {...patchOptions, ...ifMatch}), !!ifMatch);
  };

  const handleItemDelete = async (ctx, key) => {
    const ifMatch = ifMatchOf(ctx);
    return finishWrite(adapter.delete(key, ifMatch), !!ifMatch);
  };

  const handleItemClone = async (ctx, key) => {
    const body = await ctx.getBody();
    const overlay = overlayOf(body);
    const force = parseFlag(ctx.query.force);
    const result = await adapter.clone(key, item => ({...item, ...overlay}), {force});
    return result === undefined ? miss() : empty();
  };

  const handleItemMove = async (ctx, key) => {
    const body = await ctx.getBody();
    const overlay = overlayOf(body);
    const force = parseFlag(ctx.query.force);
    const result = await adapter.move(key, item => ({...item, ...overlay}), {force});
    return result === undefined ? miss() : empty();
  };

  const methodNotAllowed = (handlers = undefined) => ({
    ...error(Object.assign(new Error('Method not allowed for this route'), {status: 405, code: 'MethodNotAllowed'})),
    headers: {allow: handlers ? allowOf(handlers) : ''}
  });

  const byKeys = {__proto__: null, GET: handleGetByNames, DELETE: handleDeleteByNames};
  const cloneByKeys = {__proto__: null, PUT: handleCloneByNames};
  const moveByKeys = {__proto__: null, PUT: handleMoveByNames};

  // Route kind, then its method name, then HTTP method. Null prototypes: the
  // names come from the URL.
  const routes = {
    root: {__proto__: null, GET: handleGetAll, POST: handlePost, PATCH: handlePatchAll, DELETE: handleDeleteAll},
    collectionMethod: {
      __proto__: null,
      'by-keys': byKeys,
      'by-names': byKeys,
      load: {__proto__: null, PUT: handleLoad},
      clone: {__proto__: null, PUT: handleCloneAll},
      move: {__proto__: null, PUT: handleMoveAll},
      'clone-by-keys': cloneByKeys,
      'clone-by-names': cloneByKeys,
      'move-by-keys': moveByKeys,
      'move-by-names': moveByKeys
    },
    item: {__proto__: null, GET: handleItemGet, PUT: handleItemPut, PATCH: handleItemPatch, DELETE: handleItemDelete},
    itemMethod: {
      __proto__: null,
      clone: {__proto__: null, PUT: handleItemClone},
      move: {__proto__: null, PUT: handleItemMove}
    }
  };

  // Returns null for an unrecognized route shape — the port decides what a
  // miss means (Express/Koa fall through to the middleware chain, fetch runs
  // onMiss, Lambda answers 404, node:http answers 405).
  const dispatch = async ctx => {
    // matchRoute promotes HEAD → GET internally; route.method is effective.
    const route = matchRoute(ctx.method, ctx.path, policy.methodPrefix);
    if (route.kind === 'unknown') return null;

    const handlers = 'name' in route ? routes[route.kind][route.name] : routes[route.kind];
    const handler = handlers?.[route.method];
    if (!handler) {
      return handlers && route.method === 'OPTIONS' ? empty(204, {allow: allowOf(handlers)}) : methodNotAllowed(handlers);
    }
    try {
      return await handler(ctx, 'key' in route ? keyFromPath(route.key, adapter) : undefined);
    } catch (err) {
      return error(err);
    }
  };

  return {dispatch, error, methodNotAllowed, policy};
};
