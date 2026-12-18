// The default of `sortableIndices`, through every HTTP port and the real Adapter:
// a client can sort by the sort key of any declared index.

import test from 'tape-six';
import {Adapter} from 'dynamodb-toolkit';

import {makeMockClient} from './helpers/mock-client.js';
import {PORTS} from './helpers/rest-ports.js';

const makeAdapter = () => {
  const sent = [];
  const adapter = new Adapter({
    client: makeMockClient(async ({input}) => {
      sent.push(input);
      return {Items: [], Count: 0};
    }),
    table: 'Planets',
    keyFields: ['name'],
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
      t.equal((await call('/?sort=-mass')).status, 200);
      t.equal(sent[0].IndexName, 'by-mass');
      t.equal(sent[0].ScanIndexForward, false);
    });
  });

  test(`${port}: ?sort= prefers an LSI to a GSI with the same sort key`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {}, async call => {
      await call('/?sort=climate');
      t.equal(sent[0].IndexName, 'local-climate');
    });
  });

  test(`${port}: sortableIndices replaces the default`, async t => {
    const {adapter, sent} = makeAdapter();
    await withPort(adapter, {sortableIndices: {weight: 'by-mass'}}, async call => {
      await call('/?sort=weight');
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
}
