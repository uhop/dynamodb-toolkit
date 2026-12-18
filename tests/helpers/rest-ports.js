// Every HTTP port behind one `fetch`-style client:
// `PORTS[name](adapter, options, async call => …)`, where
// `call(pathAndQuery, init?)` resolves to `{status, json(), header(name)}`;
// `json()` is `null` for an empty body, and `header()` for an absent header.

import {createHandler} from 'dynamodb-toolkit/handler';
import {createExpressAdapter} from 'dynamodb-toolkit/express';
import {createKoaAdapter} from 'dynamodb-toolkit/koa';
import {createFetchAdapter} from 'dynamodb-toolkit/fetch';
import {createLambdaAdapter} from 'dynamodb-toolkit/lambda';

import {wrapWebResponse} from './rest-contract.js';
import {withServer} from './withServer.js';
import {withExpressServer} from './with-express-server.js';
import {withKoaServer} from './with-koa-server.js';
import {withFetchHandler} from './with-fetch-handler.js';
import {withLambdaHandler, readJsonResult} from './with-lambda-handler.js';

const overHttp = base => async (path, init) => wrapWebResponse(await fetch(base + path, init));

export const PORTS = {
  handler: (adapter, options, fn) => withServer(createHandler(adapter, options), base => fn(overHttp(base))),
  express: (adapter, options, fn) => withExpressServer(createExpressAdapter(adapter, options), base => fn(overHttp(base))),
  koa: (adapter, options, fn) => withKoaServer(createKoaAdapter(adapter, options), base => fn(overHttp(base))),
  fetch: (adapter, options, fn) =>
    withFetchHandler(createFetchAdapter(adapter, options), client => fn(async (path, init) => wrapWebResponse(await client(path, init)))),
  lambda: (adapter, options, fn) =>
    withLambdaHandler(createLambdaAdapter(adapter, options), client =>
      fn(async (path, init) => {
        const res = await client(path, init);
        return {status: res.statusCode, json: async () => readJsonResult(res), header: name => res.headers?.[name] ?? null};
      })
    )
};
