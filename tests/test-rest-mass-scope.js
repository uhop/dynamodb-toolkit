// The scope of the mass routes (PATCH /, DELETE /, PUT /-move, PUT /-clone), through every
// HTTP port and the real Adapter: the mock stands in for DynamoDB alone, so the
// assertions read the requests DynamoDB would get.

import test from 'tape-six';
import {Adapter} from 'dynamodb-toolkit';

import {makeMockClient} from './helpers/mock-client.js';
import {PORTS} from './helpers/rest-ports.js';

const TABLE = 'Planets';

const ROWS = [
  {name: 'earth', status: 'stale', '-search-name': 'earth'},
  {name: 'mars', status: 'live', '-search-name': 'mars'},
  {name: 'venus', status: 'live', '-search-name': 'venus'}
];

const overlay = {headers: {'content-type': 'application/json'}, body: JSON.stringify({seen: true})};

const ROUTES = {
  'PATCH /': {path: '/', init: {method: 'PATCH', ...overlay}},
  'DELETE /': {path: '/', init: {method: 'DELETE'}},
  'PUT /-move': {path: '/-move', init: {method: 'PUT', ...overlay}},
  'PUT /-clone': {path: '/-clone', init: {method: 'PUT', ...overlay}}
};

const makeAdapter = (overrides = {}) => {
  const reads = [];
  const written = new Set();
  const client = makeMockClient(async ({input}) => {
    if (input.UpdateExpression) {
      written.add(input.Key.name);
      return {};
    }
    if (!input.RequestItems) {
      reads.push(input);
      return {Items: input.FilterExpression ? ROWS.slice(0, 1) : ROWS};
    }
    for (const {PutRequest, DeleteRequest} of input.RequestItems[TABLE]) written.add((PutRequest?.Item || DeleteRequest.Key).name);
    return {};
  });
  const adapter = new Adapter({
    client,
    table: TABLE,
    keyFields: ['name'],
    filterable: {status: ['eq']},
    searchable: {name: 1},
    ...overrides
  });
  return {adapter, reads, written};
};

// An expression with its placeholders replaced by what they stand for.
const resolve = ({ExpressionAttributeNames: names, ExpressionAttributeValues: values}, expression) =>
  expression?.replace(/#\w+/g, alias => names[alias]).replace(/:\w+/g, alias => JSON.stringify(values[alias]));

const SCOPED = {
  'eq-status=stale': 'status = "stale"',
  'search=ear': 'contains(-search-name, "ear")',
  'eq-status=stale&search=ear': '(status = "stale") AND (contains(-search-name, "ear"))'
};

const REFUSED = [
  {title: 'a filter on a field that is not filterable', query: 'eq-color=red', code: 'BadFilterField'},
  {title: 'a filter op that is not allowed', query: 'beg-status=st', code: 'BadFilterOp'},
  {title: 'a search with nothing searchable', query: 'search=ear', code: 'BadSearch', overrides: {searchable: {}}},
  {title: 'a search whose fields are not searchable', query: 'search=ear&fields=status', code: 'BadSearch'},
  {title: 'a blank search', query: 'search=%20&confirm=true', code: 'BadSearch'}
];

for (const [port, withPort] of Object.entries(PORTS)) {
  for (const [route, {path, init}] of Object.entries(ROUTES)) {
    for (const [query, condition] of Object.entries(SCOPED)) {
      test(`${port}: ${route}?${query} touches the matching rows alone`, async t => {
        const {adapter, reads, written} = makeAdapter();
        await withPort(adapter, {}, async call => {
          const res = await call(path + '?' + query, init);
          t.equal(res.status, 200);
          t.equal(reads.length, 1);
          t.equal(resolve(reads[0], reads[0].FilterExpression), condition);
          t.deepEqual([...written], ['earth']);
        });
      });
    }

    for (const {title, query, code, overrides} of REFUSED) {
      test(`${port}: ${route} refuses ${title}`, async t => {
        const {adapter, reads, written} = makeAdapter(overrides);
        await withPort(adapter, {}, async call => {
          const res = await call(path + '?' + query, init);
          t.ok(res.status >= 400, 'refused');
          t.equal((await res.json()).code, code);
          t.equal(reads.length, 0, 'nothing read');
          t.equal(written.size, 0, 'nothing written');
        });
      });
    }

    test(`${port}: ${route} adds the filter to the scope of exampleFromContext`, async t => {
      const {adapter, reads, written} = makeAdapter({
        hooks: {
          prepareListInput: ({tenant}) => ({
            KeyConditionExpression: '#t = :t',
            ExpressionAttributeNames: {'#t': 'tenant'},
            ExpressionAttributeValues: {':t': tenant}
          })
        }
      });
      await withPort(adapter, {exampleFromContext: () => ({tenant: 'sol'})}, async call => {
        const res = await call(path + '?eq-status=stale', init);
        t.equal(res.status, 200);
        t.equal(resolve(reads[0], reads[0].KeyConditionExpression), 'tenant = "sol"');
        t.equal(resolve(reads[0], reads[0].FilterExpression), 'status = "stale"');
        t.deepEqual([...written], ['earth']);
      });
    });
  }

  for (const route of ['PUT /-move', 'PUT /-clone']) {
    test(`${port}: ${route}?sort= through a keys-only index writes whole rows`, async t => {
      const puts = [];
      const client = makeMockClient(async ({input}) => {
        if (!input.RequestItems) return {Items: ROWS.map(({name}) => ({name, mass: 1}))};
        if (input.RequestItems[TABLE].Keys) return {Responses: {[TABLE]: ROWS}};
        for (const {PutRequest} of input.RequestItems[TABLE]) if (PutRequest) puts.push(PutRequest.Item);
        return {};
      });
      const indices = {'by-mass': {type: 'gsi', pk: 'kind', sk: {name: 'mass', type: 'number'}, projection: 'keys-only', indirect: true}};
      const adapter = new Adapter({client, table: TABLE, keyFields: ['name'], filterable: {kind: ['eq']}, indices});
      await withPort(adapter, {}, async call => {
        const {path, init} = ROUTES[route];
        const res = await call(path + '?sort=mass&eq-kind=planet', init);
        t.equal(res.status, 200);
        t.deepEqual(
          puts,
          ROWS.map(row => ({...row, seen: true}))
        );
      });
    });
  }

  test(`${port}: PATCH / with no scope needs ?confirm=true`, async t => {
    const {adapter, reads, written} = makeAdapter();
    const {init} = ROUTES['PATCH /'];
    await withPort(adapter, {policy: {confirmMassDelete: false}}, async call => {
      const res = await call('/', init);
      t.equal(res.status, 400);
      t.equal((await res.json()).code, 'UnscopedMassPatch');
      t.equal(reads.length, 0);

      t.equal((await call('/?confirm=true', init)).status, 200);
      t.deepEqual([...written], ['earth', 'mars', 'venus']);
    });
  });

  test(`${port}: DELETE /?confirm=true still deletes every row`, async t => {
    const {adapter, reads, written} = makeAdapter();
    await withPort(adapter, {}, async call => {
      const res = await call('/?confirm=true', {method: 'DELETE'});
      t.equal(res.status, 200);
      t.equal(reads[0].FilterExpression, undefined);
      t.deepEqual([...written], ['earth', 'mars', 'venus']);
    });
  });
}
