// `?sort=` through every HTTP port and the real Adapter: by default, a client can
// sort by the sort key of any declared index, and DynamoDB orders the rows of one
// partition, so a sort that nothing fixes a partition for is refused.

import test from 'tape-six';
import {Adapter} from 'dynamodb-toolkit';

import {makeMockClient} from './helpers/mock-client.js';
import {PORTS} from './helpers/rest-ports.js';

const makeAdapter = hooks => {
  const sent = [];
  const adapter = new Adapter({
    client: makeMockClient(async ({input}) => {
      sent.push(input);
      return {Items: [], Count: 0};
    }),
    table: 'Planets',
    keyFields: ['name'],
    filterable: {kind: ['eq', 'ne'], name: ['eq'], mass: {ops: ['gt'], type: 'number'}},
    hooks,
    indices: {
      'by-mass': {type: 'gsi', pk: 'kind', sk: {name: 'mass', type: 'number'}},
      'by-climate': {type: 'gsi', pk: 'kind', sk: 'climate'},
      'local-climate': {type: 'lsi', sk: 'climate'},
      'by-kind': {type: 'gsi', pk: 'kind'}
    }
  });
  return {adapter, sent};
};

for (const [port, withPort] of Object.entries(PORTS)) {
  test(`${port}: ?sort= resolves to a declared index by default`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      t.equal((await call('/?sort=-mass&eq-kind=planet')).status, 200);
      t.equal(sent[0].IndexName, 'by-mass');
      t.equal(sent[0].ScanIndexForward, false);
    });
  });

  test(`${port}: ?sort= prefers an LSI to a GSI with the same sort key`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      await call('/?sort=climate&eq-name=earth');
      t.equal(sent[0].IndexName, 'local-climate');
    });
  });

  test(`${port}: ?sort= takes the index whose partition key is fixed`, async t => {
    for (const [query, index] of [
      ['sort=climate&eq-kind=planet', 'by-climate'],
      ['sort=-climate&eq-kind=planet&gt-mass=1', 'by-climate'],
      ['sort=climate&eq-name=earth', 'local-climate'],
      ['sort=climate&eq-kind=planet&eq-name=earth', 'local-climate']
    ]) {
      const {adapter, sent} = makeAdapter();
      await withPort(adapter, {}, async call => {
        t.equal((await call('/?' + query)).status, 200, query);
        t.equal(sent[0].IndexName, index, query);
        t.ok(sent[0].KeyConditionExpression);
      });
    }
  });

  test(`${port}: sortableIndices replaces the default`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {sortableIndices: {weight: 'by-mass'}}, async call => {
      await call('/?sort=weight&eq-kind=planet');
      t.equal(sent[0].IndexName, 'by-mass');
      t.equal((await call('/?sort=mass')).status, 422);
    });
  });

  test(`${port}: an empty sortableIndices allows no sort`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {sortableIndices: {}}, async call => {
      const res = await call('/?sort=mass');
      t.equal(res.status, 422);
      t.equal((await res.json()).code, 'NoIndexForSortField');
      t.equal(sent.length, 0);
    });
  });

  test(`${port}: ?sort= with no partition key is refused`, async t => {
    for (const [method, query] of [
      ['GET', 'sort=mass'],
      ['GET', 'sort=-mass&gt-mass=1'],
      ['GET', 'sort=mass&ne-kind=moon'],
      ['GET', 'sort=mass&cursor'],
      ['DELETE', 'sort=mass&gt-mass=1']
    ]) {
      const {adapter, sent} = makeAdapter();
      await withPort(adapter, {}, async call => {
        const res = await call('/?' + query, {method});
        t.equal(res.status, 422, query);
        t.equal((await res.json()).code, 'SortWithoutPartitionKey');
        t.equal(sent.length, 0);
      });
    }
  });

  test(`${port}: ?sort= takes the partition key from prepareListInput`, async t => {
    const {adapter, sent} = makeAdapter({
      prepareListInput: () => ({
        KeyConditionExpression: '#k = :k',
        ExpressionAttributeNames: {'#k': 'kind'},
        ExpressionAttributeValues: {':k': 'planet'}
      })
    });
    await withPort(adapter, {}, async call => {
      t.equal((await call('/?sort=-mass')).status, 200);
      t.equal(sent[0].IndexName, 'by-mass');
      t.equal(sent[0].ScanIndexForward, false);
    });
  });
}
