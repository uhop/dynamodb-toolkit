// A request that the client got wrong is answered with a 4xx and a code, through
// every HTTP port and the real Adapter, and nothing reaches DynamoDB.

import test from 'tape-six';
import {Adapter} from 'dynamodb-toolkit';

import {makeMockClient} from './helpers/mock-client.js';
import {PORTS} from './helpers/rest-ports.js';

const makeAdapter = () => {
  const sent = [];
  const adapter = new Adapter({
    client: makeMockClient(async ({input}) => {
      sent.push(input);
      return {Items: [{name: 'earth'}], Count: 1};
    }),
    table: 'Planets',
    keyFields: ['name'],
    technicalPrefix: '_',
    versionField: '_v',
    searchable: {climate: 1},
    searchablePrefix: '_search-',
    filterable: {status: ['eq', 'in', 'btw'], year: {ops: ['eq'], type: 'number'}, kind: ['eq'], mass: {ops: ['gt', 'lt', 'ne'], type: 'number'}},
    indices: {'by-mass': {type: 'gsi', pk: 'kind', sk: {name: 'mass', type: 'number'}}}
  });
  return {adapter, sent};
};

const options = {sortableIndices: {mass: 'by-mass'}};

const json = value => ({headers: {'content-type': 'application/json'}, body: JSON.stringify(value)});

const PATCH_ROUTES = ['/earth', '/?eq-kind=p'];

const arrayOp = op => ['PATCH', '/earth', {_arrayOps: [op]}, 400, 'BadPatch'];

const reserved = body => ['PATCH', '/earth', body, 422, 'ReservedField'];

const REFUSED = [
  ['GET', '/?eq-color=red', undefined, 422, 'BadFilterField'],
  ['DELETE', '/?eq-color=red', undefined, 422, 'BadFilterField'],
  ['GET', '/?beg-status=st', undefined, 422, 'BadFilterOp'],
  ['GET', '/?eq-year=abc', undefined, 422, 'BadFilterValue'],
  ['GET', '/?in-status=', undefined, 422, 'BadFilterValue'],
  ['GET', '/?btw-status=1', undefined, 422, 'BadFilterValue'],
  ['GET', '/?sort=mass&eq-kind=p&gt-mass=1&lt-mass=5', undefined, 422, 'BadFilterCombination'],
  ['DELETE', '/?sort=mass&eq-kind=p&ne-mass=1', undefined, 422, 'BadFilterCombination'],
  ['GET', '/?sort=color', undefined, 422, 'NoIndexForSortField'],
  ['GET', '/?sort=mass&consistent=yes', undefined, 422, 'ConsistentReadOnGSIRejected'],
  ['GET', '/?fields=*unknown', undefined, 400, 'BadFields'],
  ['GET', '/%E0%A4%A', undefined, 400, 'BadKey'],
  ['PUT', '/%E0%A4%A/-clone', {}, 400, 'BadKey'],
  ...['POST /', 'PUT /earth', ...PATCH_ROUTES.map(path => 'PATCH ' + path)].flatMap(route => {
    const [method, path] = route.split(' ');
    return [undefined, null, [1], 'text', 5].map(body => [method, path, body, 400, 'BadBody']);
  }),
  ['POST', '/', {name: 'earth', _secret: 1}, 422, 'ReservedField'],
  ['PUT', '/earth', {_secret: 1}, 422, 'ReservedField'],
  ['PATCH', '/?eq-kind=p', {_arrayOps: [{op: 'increment', path: 'mass', value: 1}]}, 400, 'BadPatch'],
  ...[{}, {name: 'mars'}, {_dele: ['mass']}, {_delete: [], _arrayOps: []}].map(body => ['PATCH', '/?eq-kind=p', body, 400, 'BadPatch']),
  ['PATCH', '/?eq-kind=p', {_delete: ['_v']}, 422, 'ReservedField'],
  ['PATCH', '/?eq-kind=p', {_arrayOps: [{op: 'add', path: '_v', value: 5}]}, 422, 'ReservedField'],
  ['PUT', '/-load', [{name: 'earth', _secret: 1}], 422, 'ReservedField'],
  arrayOp(null),
  arrayOp({op: 'increment', path: 'mass', value: 1}),
  arrayOp({op: 'toString', path: 'mass'}),
  arrayOp({op: 'append', values: [1]}),
  arrayOp({op: 'append', path: 'moons'}),
  arrayOp({op: 'prepend', path: 'moons', values: 'luna'}),
  arrayOp({op: 'add', path: 'mass'}),
  arrayOp({op: 'setAtIndex', path: 'moons', index: 0}),
  arrayOp({op: 'setAtIndex', path: 'moons', value: 1}),
  arrayOp({op: 'removeAtIndex', path: 'moons', index: -1}),
  arrayOp({op: 'removeAtIndex', path: 'moons', index: '0], climate, moons[0'}),
  ['PATCH', '/earth', {_delete: [5]}, 400, 'BadPatch'],
  ['PATCH', '/earth', {_delete: ['']}, 400, 'BadPatch'],
  reserved({_delete: ['_v']}),
  reserved({_delete: ['mass', '_search-climate']}),
  reserved({_delete: ['_meta.x']}),
  reserved({_arrayOps: [{op: 'add', path: '_v', value: 5}]}),
  reserved({_arrayOps: [{op: 'setAtIndex', path: '_search-climate', index: 0, value: 'x'}]}),
  ['PUT', '/earth?force=true', {_v: 'abc'}, 422, 'BadVersion'],
  ['PUT', '/-load', [{name: 'earth', _v: 'abc'}], 422, 'BadVersion']
];

for (const [port, withPort] of Object.entries(PORTS)) {
  for (const [method, path, body, status, code] of REFUSED) {
    test(`${port}: ${method} ${path} ${body === undefined ? '' : JSON.stringify(body)} is ${status} ${code}`, async t => {
      const {adapter, sent} = makeAdapter();
      await withPort(adapter, options, async call => {
        const res = await call(path, {method, ...(body !== undefined && json(body))});
        t.equal(res.status, status);
        t.equal((await res.json())?.code, code);
        t.equal(sent.length, 0);
      });
    });
  }

  test(`${port}: policy.statusCodes.validation sets the status of a refused filter`, async t => {
    const {adapter} = makeAdapter();
    await withPort(adapter, {policy: {statusCodes: {validation: 400}}}, async call => {
      t.equal((await call('/?eq-color=red')).status, 400);
      t.equal((await call('/?eq-year=abc')).status, 400);
    });
  });

  test(`${port}: every array op with its fields reaches DynamoDB`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      const _arrayOps = [
        {op: 'append', path: 'a', values: [1]},
        {op: 'prepend', path: 'b', values: [2]},
        {op: 'setAtIndex', path: 'c', index: 0, value: null},
        {op: 'removeAtIndex', path: 'd', index: 3},
        {op: 'add', path: 'e', value: 0}
      ];
      const res = await call('/earth', {method: 'PATCH', ...json({_arrayOps, _delete: ['f.g']})});
      t.equal(res.status, 204);
      t.equal(sent.length, 1);
    });
  });

  test(`${port}: ?fields=*keys projects the key fields`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      const res = await call('/?fields=*keys,climate');
      t.equal(res.status, 200);
      const {ProjectionExpression, ExpressionAttributeNames} = sent[0];
      t.deepEqual(
        ProjectionExpression.split(',').map(alias => ExpressionAttributeNames[alias.trim()]),
        ['name', 'climate']
      );
    });
  });
}
