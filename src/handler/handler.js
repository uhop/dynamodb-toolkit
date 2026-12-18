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
  if (result.headers) for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  if (result.type === 'empty') {
    res.end();
    return;
  }

  const isText = result.type === 'text';
  res.setHeader('Content-Type', isText ? result.contentType : JSON_TYPE);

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

export const createHandler = (adapter, options = {}) => {
  const {exampleFromContext} = options;
  const engine = createEngine(adapter, {
    ...options,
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
        header: name => req.headers?.[name],
        getBody: () => readJsonBody(req, maxBodyBytes),
        urlBuilder: urlBuilderFor(url)
      });
      send(req, res, result || engine.methodNotAllowed());
    } catch (err) {
      send(req, res, engine.error(err));
    }
  };
};
