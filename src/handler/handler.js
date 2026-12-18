// @ts-self-types="./handler.d.ts"
// node:http request handler — wires rest-core to a (req, res) function.
// Duck-types req/res so the handler is runtime-neutral (Node, Bun, Deno's std/http compat).

import {
  parseFields,
  parseSort,
  parseFilter,
  parseSearch,
  parsePatch,
  parseNames,
  parsePaging,
  parseFlag,
  parseCursor,
  buildEnvelope,
  buildMassResult,
  paginationLinks,
  mergePolicy,
  mapErrorStatus
} from '../rest-core/index.js';
import {buildMassOptions} from '../rest-core/builders/build-mass-options.js';

import {matchRoute} from './match-route.js';
import {readJsonBody} from './read-json-body.js';
import {NoIndexForSortField} from '../errors.js';
import {Buffer} from 'node:buffer';

const sendJson = (req, res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const serialized = body == null ? '' : JSON.stringify(body);
  if (req.method === 'HEAD') {
    // HEAD mirrors GET's headers + Content-Length with an empty body.
    res.setHeader('Content-Length', String(Buffer.byteLength(serialized, 'utf8')));
    res.end();
    return;
  }
  res.end(serialized);
};

const sendNoContent = (res, status = 204) => {
  res.statusCode = status;
  res.end();
};

const sendText = (req, res, status, contentType, body, headers) => {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
    res.end();
    return;
  }
  res.end(body);
};

// JSONL rendering: one item per line, no envelope. Page metadata that has no
// line to live on rides response headers (x-cursor).
const sendNdjson = (req, res, result) => {
  const body = result.data.map(item => JSON.stringify(item) + '\n').join('');
  const headers = result.cursor ? {'x-cursor': result.cursor} : undefined;
  sendText(req, res, 200, 'application/x-ndjson; charset=utf-8', body, headers);
};

const requestUrl = req => {
  // Strip non-URL-safe characters from the Host header — defends against
  // `new URL('http://a b')` crashes on malformed headers.
  const rawHost = req.headers?.host || 'localhost';
  const host = rawHost.replace(/[^\w.:-]/g, '') || 'localhost';
  // Collapse leading slashes so an attacker can't pivot the URL's origin
  // via `GET //evil.com/path HTTP/1.1`. We only care about path + query here.
  const path = (req.url || '/').replace(/^\/+/, '/');
  return new URL(path, `http://${host}`);
};

// Build a sortable-indices map from the adapter's declared `indices`.
// Walks every declared index that has an `sk` and maps its `sk.name` →
// index name. When two indices would map the same field, LSI wins over
// GSI (LSIs are cheaper + support strong consistency). The returned map
// is a convenience default; user-supplied `options.sortableIndices` wins
// when provided (e.g., to restrict which fields are publicly sortable).
const buildSortableFromIndices = indices => {
  const out = {};
  const lsiFields = new Set();
  for (const [name, spec] of Object.entries(indices)) {
    if (!spec.sk) continue;
    const field = spec.sk.name;
    if (spec.type === 'lsi') {
      out[field] = name;
      lsiFields.add(field);
    } else if (!lsiFields.has(field) && !out[field]) {
      out[field] = name;
    }
  }
  return out;
};

export const createHandler = (adapter, options = {}) => {
  const policy = mergePolicy(options.policy);
  const sortableIndices = options.sortableIndices || buildSortableFromIndices(adapter.indices || {});
  const keyFromPath = options.keyFromPath || ((rawKey, adp) => ({[adp.keyFields[0].name]: rawKey}));
  const exampleFromContext = options.exampleFromContext || (() => ({}));
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  // Build adapter list options from a parsed query.
  // Expand `*<wildcard>` tokens in a parsed fields array against this
  // adapter's declared projections. Currently: `*keys` → the adapter's
  // declared `keyFields` names. Unknown wildcards throw (silent
  // pass-through would silently misroute to a non-existent attribute).
  // Non-wildcard field names pass through; duplicates are deduped while
  // preserving first-seen order.
  const expandFieldsWildcards = fields => {
    if (!fields) return fields;
    const list = Array.isArray(fields) ? fields : [fields];
    const hasWildcard = list.some(f => typeof f === 'string' && f.startsWith('*'));
    if (!hasWildcard) return fields;
    const seen = new Set();
    const out = [];
    const push = f => {
      if (!seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    };
    for (const f of list) {
      if (typeof f === 'string' && f.startsWith('*')) {
        if (f === '*keys') {
          for (const kf of adapter.keyFields || []) push(kf.name);
        } else {
          throw new Error(`Unknown fields wildcard '${f}'. Supported: '*keys'.`);
        }
      } else {
        push(f);
      }
    }
    return out;
  };

  const buildListOptions = query => {
    const fields = expandFieldsWildcards(parseFields(query.fields));
    const search = parseSearch(query.search);
    const filter = parseFilter(query);
    const paging = parsePaging(query, {defaultLimit: policy.defaultLimit, maxLimit: policy.maxLimit, maxOffset: policy.maxOffset});
    const consistent = parseFlag(query.consistent);
    /** @type {import('../adapter/adapter.js').ListOptions} */
    const out = {
      ...paging,
      consistent,
      needTotal: policy.needTotal
    };
    if (fields) out.fields = fields;
    if (search) out.search = search.query;
    if (filter.length) out.filter = filter;
    return out;
  };

  // Resolve a `?sort=...` query into {index, descending}. Throws
  // `NoIndexForSortField` when the sort field has no matching index —
  // toolkit-wide policy: no in-memory sort.
  const resolveSort = query => {
    const sort = parseSort(query.sort);
    if (!sort) return {index: undefined, descending: false};
    const index = sortableIndices[sort.field];
    if (!index) throw new NoIndexForSortField(sort.field);
    return {index, descending: sort.direction === 'desc'};
  };

  const sendError = (req, res, err) => {
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : mapErrorStatus(err, policy.statusCodes);
    sendJson(req, res, status, policy.errorBody(err));
  };

  // --- collection-level handlers ---

  const handleGetAll = async (req, res, query) => {
    const opts = buildListOptions(query);
    const {index, descending} = resolveSort(query);
    if (descending) opts.descending = true;
    const example = exampleFromContext(query, null);

    const format = query.format;
    if (format !== undefined && format !== 'json' && format !== 'jsonl') {
      return sendError(
        req,
        res,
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
    if ('cursor' in query) {
      const cursor = parseCursor(query.cursor);
      if (cursor) opts.cursor = cursor;
      const result = await adapter.getPage(opts, example, index);
      if (jsonl) return sendNdjson(req, res, result);
      return sendJson(req, res, 200, buildEnvelope(result, {keys: policy.envelope}));
    }

    const result = await adapter.getList(opts, example, index);
    if (jsonl) return sendNdjson(req, res, result);

    const baseUrl = requestUrl(req);
    const urlBuilder = ({offset, limit}) => {
      const u = new URL(baseUrl);
      u.searchParams.set('offset', String(offset));
      u.searchParams.set('limit', String(limit));
      return u.pathname + u.search;
    };
    const links = paginationLinks(result.offset, result.limit, result.total, urlBuilder);
    const envelopeOpts = {keys: policy.envelope};
    if (links.prev || links.next) envelopeOpts.links = links;
    sendJson(req, res, 200, buildEnvelope(result, envelopeOpts));
  };

  const handlePost = async (req, res) => {
    const body = await readJsonBody(req, maxBodyBytes);
    await adapter.post(body);
    sendNoContent(res);
  };

  const handleDeleteAll = async (req, res, query) => {
    const opts = buildListOptions(query);
    const {index} = resolveSort(query);
    const example = exampleFromContext(query, null);
    // Delete-all footgun guard: an unscoped DELETE / must be explicit.
    if (policy.confirmMassDelete && !opts.filter && !opts.search && !(example && Object.keys(example).length) && !parseFlag(query.confirm)) {
      return sendError(
        req,
        res,
        Object.assign(new Error("Unscoped mass delete requires '?confirm=true' (or a filter / search scope)"), {
          status: 400,
          code: 'UnscopedMassDelete'
        })
      );
    }
    const massOpts = buildMassOptions(query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.deleteListByParams(params, massOpts);
    sendJson(req, res, 200, buildMassResult(r));
  };

  // --- /-by-keys handlers (route + `keys` param; `-by-names` / `names` are legacy aliases) ---

  const namesOf = query => parseNames(query.keys ?? query.names);

  const handleGetByNames = async (req, res, query) => {
    const names = namesOf(query);
    const fields = parseFields(query.fields);
    const consistent = parseFlag(query.consistent);
    const keys = names.map(name => keyFromPath(name, adapter));
    const items = await adapter.getByKeys(keys, fields, {consistent});
    sendJson(req, res, 200, items);
  };

  const handleDeleteByNames = async (req, res, query) => {
    const namesQ = namesOf(query);
    let names = namesQ;
    if (!names.length) {
      const body = await readJsonBody(req, maxBodyBytes);
      if (Array.isArray(body)) names = body.map(s => String(s));
    }
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.deleteByKeys(keys);
    sendJson(req, res, 200, buildMassResult(r));
  };

  const handleCloneByNames = async (req, res, query) => {
    const namesQ = namesOf(query);
    const body = await readJsonBody(req, maxBodyBytes);
    let names = namesQ;
    if (!names.length && Array.isArray(body)) names = body.map(s => String(s));
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.cloneByKeys(keys, item => ({...item, ...overlay}));
    sendJson(req, res, 200, buildMassResult(r));
  };

  const handleMoveByNames = async (req, res, query) => {
    const namesQ = namesOf(query);
    const body = await readJsonBody(req, maxBodyBytes);
    let names = namesQ;
    if (!names.length && Array.isArray(body)) names = body.map(s => String(s));
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const keys = names.map(name => keyFromPath(name, adapter));
    const r = await adapter.moveByKeys(keys, item => ({...item, ...overlay}));
    sendJson(req, res, 200, buildMassResult(r));
  };

  const handleLoad = async (req, res) => {
    const body = await readJsonBody(req, maxBodyBytes);
    if (!Array.isArray(body)) {
      return sendError(req, res, Object.assign(new Error('Body must be an array of items'), {status: 400, code: 'BadLoadBody'}));
    }
    const r = await adapter.putItems(body);
    sendJson(req, res, 200, buildMassResult(r));
  };

  const handleCloneAll = async (req, res, query) => {
    const body = await readJsonBody(req, maxBodyBytes);
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const opts = buildListOptions(query);
    const {index} = resolveSort(query);
    // Body-always-parsed invariant: pass the parsed body (not null) to
    // exampleFromContext so consumers can derive scope from both query + body.
    const example = exampleFromContext(query, body);
    const massOpts = buildMassOptions(query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.cloneListByParams(params, item => ({...item, ...overlay}), massOpts);
    sendJson(req, res, 200, buildMassResult(r));
  };

  const handleMoveAll = async (req, res, query) => {
    const body = await readJsonBody(req, maxBodyBytes);
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const opts = buildListOptions(query);
    const {index} = resolveSort(query);
    const example = exampleFromContext(query, body);
    const massOpts = buildMassOptions(query, opts);
    const params = await adapter._buildListParams(opts, false, example, index);
    const r = await adapter.moveListByParams(params, item => ({...item, ...overlay}), massOpts);
    sendJson(req, res, 200, buildMassResult(r));
  };

  // --- item-level handlers ---

  const handleItemGet = async (req, res, key, query) => {
    const fields = parseFields(query.fields);
    const consistent = parseFlag(query.consistent);
    const item = await adapter.getByKey(key, fields, {consistent});
    if (item === undefined) return sendNoContent(res, policy.statusCodes.miss);
    sendJson(req, res, 200, item);
  };

  const handleItemPut = async (req, res, key, query) => {
    const body = /** @type {Record<string, unknown> | null | undefined} */ (await readJsonBody(req, maxBodyBytes));
    const force = parseFlag(query.force);
    // Merge URL key into body so the user need not repeat it
    const merged = {...body, ...key};
    await adapter.put(merged, {force});
    sendNoContent(res);
  };

  const handleItemPatch = async (req, res, key) => {
    const body = /** @type {Record<string, unknown> | null | undefined} */ (await readJsonBody(req, maxBodyBytes));
    const {patch, options} = parsePatch(body, {metaPrefix: policy.metaPrefix});
    await adapter.patch(key, patch, options);
    sendNoContent(res);
  };

  const handleItemDelete = async (_req, res, key) => {
    await adapter.delete(key);
    sendNoContent(res);
  };

  const handleItemClone = async (req, res, key, query) => {
    const body = await readJsonBody(req, maxBodyBytes);
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const force = parseFlag(query.force);
    const result = await adapter.clone(key, item => ({...item, ...overlay}), {force});
    if (result === undefined) return sendNoContent(res, policy.statusCodes.miss);
    sendNoContent(res);
  };

  const handleItemMove = async (req, res, key, query) => {
    const body = await readJsonBody(req, maxBodyBytes);
    const overlay = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const force = parseFlag(query.force);
    const result = await adapter.move(key, item => ({...item, ...overlay}), {force});
    if (result === undefined) return sendNoContent(res, policy.statusCodes.miss);
    sendNoContent(res);
  };

  return async (req, res) => {
    try {
      const url = requestUrl(req);
      const query = Object.fromEntries(url.searchParams);
      // matchRoute promotes HEAD → GET internally; route.method is effective.
      const route = matchRoute(req.method, url.pathname, policy.methodPrefix);

      switch (route.kind) {
        case 'root':
          if (route.method === 'GET') return await handleGetAll(req, res, query);
          if (route.method === 'POST') return await handlePost(req, res);
          if (route.method === 'DELETE') return await handleDeleteAll(req, res, query);
          break;
        case 'collectionMethod': {
          const byKeys = route.name === 'by-keys' || route.name === 'by-names';
          if (route.method === 'GET' && byKeys) return await handleGetByNames(req, res, query);
          if (route.method === 'DELETE' && byKeys) return await handleDeleteByNames(req, res, query);
          if (route.method === 'PUT' && route.name === 'load') return await handleLoad(req, res);
          if (route.method === 'PUT' && route.name === 'clone') return await handleCloneAll(req, res, query);
          if (route.method === 'PUT' && route.name === 'move') return await handleMoveAll(req, res, query);
          if (route.method === 'PUT' && (route.name === 'clone-by-keys' || route.name === 'clone-by-names')) return await handleCloneByNames(req, res, query);
          if (route.method === 'PUT' && (route.name === 'move-by-keys' || route.name === 'move-by-names')) return await handleMoveByNames(req, res, query);
          break;
        }
        case 'item': {
          const key = keyFromPath(route.key, adapter);
          if (route.method === 'GET') return await handleItemGet(req, res, key, query);
          if (route.method === 'PUT') return await handleItemPut(req, res, key, query);
          if (route.method === 'PATCH') return await handleItemPatch(req, res, key);
          if (route.method === 'DELETE') return await handleItemDelete(req, res, key);
          break;
        }
        case 'itemMethod': {
          const key = keyFromPath(route.key, adapter);
          if (route.method === 'PUT' && route.name === 'clone') return await handleItemClone(req, res, key, query);
          if (route.method === 'PUT' && route.name === 'move') return await handleItemMove(req, res, key, query);
          break;
        }
      }
      return sendError(req, res, Object.assign(new Error('Method not allowed for this route'), {status: 405, code: 'MethodNotAllowed'}));
    } catch (err) {
      sendError(req, res, err);
    }
  };
};
