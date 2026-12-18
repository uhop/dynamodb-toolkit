// @ts-self-types="./handler.d.ts"
// node:http port of the shared REST engine (../http/engine.js): translates
// `(req, res)` into the engine's ctx contract and renders its neutral results.
// Duck-types req/res so the handler is runtime-neutral (Node, Bun, Deno's
// std/http compat). Quirk owned here: node:http writes a HEAD response as given,
// so the body is dropped and its length is kept.

import {createEngine} from '../http/engine.js';
import {readJsonBody} from './read-json-body.js';
import {Buffer} from 'node:buffer';

const JSON_TYPE = 'application/json; charset=utf-8';

const send = (req, res, result) => {
  res.statusCode = result.status;
  if (result.type === 'empty') {
    res.end();
    return;
  }

  const isText = result.type === 'text';
  res.setHeader('Content-Type', isText ? result.contentType : JSON_TYPE);
  if (result.headers) for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);

  const body = isText ? result.body : result.body == null ? '' : JSON.stringify(result.body);
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
    res.end();
    return;
  }
  res.end(body);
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

const urlBuilderFor =
  url =>
  ({offset, limit}) => {
    const u = new URL(url);
    u.searchParams.set('offset', String(offset));
    u.searchParams.set('limit', String(limit));
    return u.pathname + u.search;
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
  const {exampleFromContext} = options;
  const engine = createEngine(adapter, {
    ...options,
    sortableIndices: options.sortableIndices || buildSortableFromIndices(adapter.indices || {}),
    exampleFromContext: exampleFromContext && (({query, body}) => exampleFromContext(query, body))
  });
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  return async (req, res) => {
    try {
      const url = requestUrl(req);
      const result = await engine.dispatch({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        getBody: () => readJsonBody(req, maxBodyBytes),
        urlBuilder: urlBuilderFor(url)
      });
      send(req, res, result || engine.methodNotAllowed());
    } catch (err) {
      send(req, res, engine.error(err));
    }
  };
};
