// HTTP semantics that every port shares, through the real Adapter.

import test from 'tape-six';
import {Adapter} from 'dynamodb-toolkit';

import {makeMockClient} from './helpers/mock-client.js';
import {PORTS} from './helpers/rest-ports.js';

const json = value => ({headers: {'content-type': 'application/json'}, body: JSON.stringify(value)});

const makeAdapter = () => {
  const sent = [];
  const client = makeMockClient(async ({input}) => {
    sent.push(input);
    return {};
  });
  return {adapter: new Adapter({client, table: 'Planets', keyFields: ['name']}), sent};
};

const MISSES = [
  ['GET', '/nowhere'],
  ['PUT', '/nowhere/-clone', {}],
  ['PUT', '/nowhere/-move', {}]
];

const ALLOWED = {
  '/': 'GET, HEAD, POST, DELETE, OPTIONS',
  '/-by-keys': 'GET, HEAD, DELETE, OPTIONS',
  '/-by-names': 'GET, HEAD, DELETE, OPTIONS',
  '/-load': 'PUT, OPTIONS',
  '/-clone': 'PUT, OPTIONS',
  '/-move-by-keys': 'PUT, OPTIONS',
  '/earth': 'GET, HEAD, PUT, PATCH, DELETE, OPTIONS',
  '/earth/-move': 'PUT, OPTIONS'
};

for (const [port, withPort] of Object.entries(PORTS)) {
  test(`${port}: a miss is a 404 with the error envelope`, async t => {
    await withPort(makeAdapter().adapter, {}, async call => {
      for (const [method, path, body] of MISSES) {
        const res = await call(path, {method, ...(body && json(body))});
        t.equal(res.status, 404, method + ' ' + path);
        t.equal((await res.json())?.code, 'NotFound');
      }
    });
  });

  test(`${port}: the policy shapes a miss`, async t => {
    const {adapter} = makeAdapter();
    await withPort(adapter, {policy: {statusCodes: {miss: 410}, errorBody: err => ({oops: err.code})}}, async call => {
      const res = await call('/nowhere');
      t.equal(res.status, 410);
      t.deepEqual(await res.json(), {oops: 'NotFound'});
    });
    await withPort(adapter, {policy: {statusCodes: {miss: 204}}}, async call => {
      const res = await call('/nowhere');
      t.equal(res.status, 204);
      t.equal(await res.json(), null, 'a success status has no body');
    });
  });

  test(`${port}: OPTIONS and a 405 name the methods of the route`, async t => {
    const {adapter, sent} = makeAdapter();
    const keyFromPath = () => {
      throw new Error('no key is needed');
    };
    await withPort(adapter, {keyFromPath}, async call => {
      for (const [path, allow] of Object.entries(ALLOWED)) {
        const options = await call(path, {method: 'OPTIONS'});
        t.equal(options.status, 204, 'OPTIONS ' + path);
        t.equal(options.header('allow'), allow);
        t.equal(await options.json(), null);

        const method = path === '/' ? 'PUT' : 'POST';
        const refused = await call(path, {method, ...json({})});
        t.equal(refused.status, 405, method + ' ' + path);
        t.equal(refused.header('allow'), allow);
        t.equal((await refused.json())?.code, 'MethodNotAllowed');
      }
      t.equal(sent.length, 0);
    });
  });

  test(`${port}: an unknown route method allows nothing`, async t => {
    await withPort(makeAdapter().adapter, {}, async call => {
      for (const path of ['/-nope', '/-constructor', '/-__proto__', '/earth/-toString']) {
        for (const method of ['GET', 'OPTIONS']) {
          const res = await call(path, {method});
          t.equal(res.status, 405, method + ' ' + path);
          t.equal(res.header('allow'), '');
        }
      }
    });
  });
}
