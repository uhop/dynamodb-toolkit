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
  '/': 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
  '/-by-keys': 'GET, HEAD, DELETE, OPTIONS',
  '/-by-names': 'GET, HEAD, DELETE, OPTIONS',
  '/-load': 'PUT, OPTIONS',
  '/-clone': 'PUT, OPTIONS',
  '/-move-by-keys': 'PUT, OPTIONS',
  '/earth': 'GET, HEAD, PUT, PATCH, DELETE, OPTIONS',
  '/earth/-move': 'PUT, OPTIONS'
};

const refusal = (name, props) => Object.assign(new Error(name), {name, ...props});

// `stored` answers every read, and `fail`, when set, rejects every write.
const makeVersioned = ({stored, fail, ...options} = {}) => {
  const sent = [];
  const client = makeMockClient(async ({constructor, input}) => {
    sent.push(input);
    if (constructor.name === 'GetCommand') return stored ? {Item: {...stored}} : {};
    if (fail) throw fail;
    return {};
  });
  return {adapter: new Adapter({client, table: 'Planets', keyFields: ['name'], technicalPrefix: '_', versionField: '_v', ...options}), sent};
};

const CCF = refusal('ConditionalCheckFailedException');

const EARTH = {name: 'earth', mass: 1, _v: 3};

const WRITES = [
  ['PUT', {mass: 2}],
  ['PATCH', {mass: 2}],
  ['DELETE', undefined]
];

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

  test(`${port}: an item's ETag is its version`, async t => {
    const {adapter, sent} = makeVersioned({stored: EARTH});
    await withPort(adapter, {}, async call => {
      const whole = await call('/earth');
      t.equal(whole.header('etag'), '"3"');
      t.deepEqual(await whole.json(), EARTH);
      t.equal((await call('/earth', {method: 'HEAD'})).header('etag'), '"3"');

      const part = await call('/earth?fields=mass');
      t.equal(part.header('etag'), '"3"', 'a projection has the tag too');
      t.deepEqual(await part.json(), {mass: 1}, 'and no field that was not asked for');
      t.deepEqual(Object.values(sent.at(-1).ExpressionAttributeNames), ['mass', '_v']);
      t.deepEqual(await (await call('/earth?fields=mass,_v')).json(), {mass: 1, _v: 3});
    });
  });

  test(`${port}: If-None-Match on a GET`, async t => {
    await withPort(makeVersioned({stored: EARTH}).adapter, {}, async call => {
      for (const tag of ['"3"', 'W/"3"', '"1", "3"', '*']) {
        const res = await call('/earth', {headers: {'if-none-match': tag}});
        t.equal(res.status, 304, tag);
        t.equal(res.header('etag'), '"3"');
        t.equal(await res.json(), null);
      }
      t.equal((await call('/earth', {headers: {'if-none-match': '"2"'}})).status, 200);
    });
  });

  test(`${port}: If-Match conditions a write on the version and on existence`, async t => {
    for (const [method, body] of WRITES) {
      const {adapter, sent} = makeVersioned();
      await withPort(adapter, {}, async call => {
        const {headers, ...init} = body ? json(body) : {};
        const res = await call('/earth?force=yes', {method, ...init, headers: {...headers, 'if-match': '"3"'}});
        t.equal(res.status, 204, method);
        const {ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues, Item} = sent[0];
        t.matchString(ConditionExpression, /AND \(attribute_exists\(/);
        t.ok(Object.values(ExpressionAttributeNames).includes('_v'));
        t.ok(Object.values(ExpressionAttributeValues).includes(3));
        if (Item) t.equal(Item._v, 4);

        await call('/earth', {method, ...init, headers: {...headers, 'if-match': '*'}});
        t.matchString(sent[1].ConditionExpression, /attribute_exists\(/);
      });
    }
  });

  test(`${port}: a failed precondition is a 412, and any other conflict a 409`, async t => {
    for (const [method, body] of WRITES) {
      const {headers, ...init} = body ? json(body) : {};
      const statusOf = async (options, extra) => {
        let res;
        await withPort(makeVersioned(options).adapter, {}, async call => {
          res = await call('/earth', {method, ...init, headers: {...headers, ...extra}});
          if (res.status === 412) t.equal((await res.json()).code, 'PreconditionFailed');
        });
        return res.status;
      };
      const canceled = (...codes) => ({
        fail: refusal('TransactionCanceledException', {CancellationReasons: codes.map(Code => ({Code}))}),
        hooks: {checkConsistency: async () => [{action: 'check', params: {}}]}
      });
      const stale = {'if-match': '"2"'};
      t.equal(await statusOf({fail: CCF}, stale), 412, method);
      t.equal(await statusOf({fail: CCF}), 409, 'no precondition');
      t.equal(await statusOf(canceled('None', 'ConditionalCheckFailed'), stale), 412, 'the write of a transaction');
      t.equal(await statusOf(canceled('ConditionalCheckFailed', 'None'), stale), 409, 'a check beside it');
    }
  });

  test(`${port}: an If-Match that can't match sends nothing`, async t => {
    const {adapter, sent} = makeVersioned();
    await withPort(adapter, {}, async call => {
      for (const tag of ['"abc"', 'W/"3"', '"1", "3"', '3']) {
        const res = await call('/earth', {method: 'DELETE', headers: {'if-match': tag}});
        t.equal(res.status, 412, tag);
      }
      t.equal(sent.length, 0);
    });
  });

  test(`${port}: PUT with If-None-Match: * only creates`, async t => {
    const put = extra => ({method: 'PUT', ...json({mass: 1}), headers: {'content-type': 'application/json', 'if-none-match': '*', ...extra}});
    const {adapter, sent} = makeVersioned();
    await withPort(adapter, {}, async call => {
      t.equal((await call('/earth', put())).status, 204);
      t.matchString(sent[0].ConditionExpression, /^attribute_not_exists/);
      t.equal((await call('/earth', put({'if-match': '"3"'}))).status, 412, 'both at once never hold');
      t.equal(sent.length, 1);
    });
    await withPort(makeVersioned({fail: CCF}).adapter, {}, async call => {
      t.equal((await call('/earth', put())).status, 412);
    });
  });

  test(`${port}: without versionField there is no version to match`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      t.equal((await call('/earth', {method: 'DELETE', headers: {'if-match': '"3"'}})).status, 204);
      t.notOk('ConditionExpression' in sent[0]);
    });
    await withPort(makeVersioned({stored: {name: 'earth'}}).adapter, {}, async call => {
      const res = await call('/earth', {headers: {'if-none-match': '*'}});
      t.notEqual(res.header('etag'), '"undefined"', 'an item written before versionField has no tag of ours');
    });
  });
}
