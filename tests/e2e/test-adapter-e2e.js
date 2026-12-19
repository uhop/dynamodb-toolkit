// End-to-end Adapter tests against DynamoDB Local (Docker).
// Skips entirely when Docker is unavailable.

import test, {beforeAll, afterAll} from 'tape-six';
import {DynamoDBClient, CreateTableCommand, DeleteTableCommand} from '@aws-sdk/client-dynamodb';
import {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';

import {Adapter, raw, Raw} from 'dynamodb-toolkit';
import {tableSchema} from '../fixtures/table-schema.js';
import {planets} from '../fixtures/planets.js';
import {startDynamoDBLocal} from '../helpers/dynamodb-local.js';

const ctx = {skip: false, reason: null};

beforeAll(async () => {
  const local = await startDynamoDBLocal();
  if (local.skip) {
    ctx.skip = true;
    ctx.reason = local.reason;
    return;
  }

  ctx.local = local;
  ctx.client = new DynamoDBClient({
    endpoint: local.endpoint,
    region: 'us-east-1',
    credentials: {accessKeyId: 'fake', secretAccessKey: 'fake'}
  });
  ctx.docClient = DynamoDBDocumentClient.from(ctx.client, {
    marshallOptions: {removeUndefinedValues: true}
  });
  ctx.tableName = 'planets-' + Math.random().toString(36).slice(2, 8);
  await ctx.client.send(new CreateTableCommand(tableSchema(ctx.tableName)));

  ctx.adapter = new Adapter({
    client: ctx.docClient,
    table: ctx.tableName,
    keyFields: ['name'],
    searchable: {climate: 1, terrain: 1}
  });
});

afterAll(async () => {
  if (ctx.skip) return;
  try {
    await ctx.client.send(new DeleteTableCommand({TableName: ctx.tableName}));
  } catch {
    // Table may already be gone
  }
  await ctx.local.stop();
  ctx.docClient.destroy();
  ctx.client.destroy();
});

const skipIfNoDocker = t => {
  if (ctx.skip) {
    t.comment('SKIP: ' + ctx.reason);
    return true;
  }
  return false;
};

// --- bulk load ---

test('e2e: putAll loads all planets', async t => {
  if (skipIfNoDocker(t)) return;
  const r = await ctx.adapter.putAll(planets);
  t.equal(r.processed, planets.length, `${planets.length} items written`);
});

test('e2e: getByKey reads a single planet', async t => {
  if (skipIfNoDocker(t)) return;
  const item = await ctx.adapter.getByKey({name: 'Tatooine'});
  t.equal(item.name, 'Tatooine');
  t.equal(item.climate, 'arid');
});

test('e2e: getByKey on missing returns undefined', async t => {
  if (skipIfNoDocker(t)) return;
  const item = await ctx.adapter.getByKey({name: 'NeverWas'});
  t.equal(item, undefined);
});

test('e2e: getByKey with field projection', async t => {
  if (skipIfNoDocker(t)) return;
  const item = await ctx.adapter.getByKey({name: 'Hoth'}, ['name', 'climate']);
  t.equal(item.name, 'Hoth');
  t.equal(item.climate, 'frozen');
  t.equal(item.diameter, undefined, 'unprojected field absent');
});

test('e2e: getByKeys returns multiple', async t => {
  if (skipIfNoDocker(t)) return;
  const items = await ctx.adapter.getByKeys([{name: 'Hoth'}, {name: 'Tatooine'}, {name: 'Bespin'}]);
  t.equal(items.length, 3);
  const names = items.map(i => i.name).sort();
  t.deepEqual(names, ['Bespin', 'Hoth', 'Tatooine']);
});

test('e2e: getByKeys is length-preserving with undefined at misses', async t => {
  if (skipIfNoDocker(t)) return;
  const items = await ctx.adapter.getByKeys([{name: 'Hoth'}, {name: 'NeverWas'}, {name: 'Tatooine'}]);
  t.equal(items.length, 3, 'length matches input keys');
  t.equal(items[0]?.name, 'Hoth');
  t.equal(items[1], undefined, 'missing key → undefined at same position');
  t.equal(items[2]?.name, 'Tatooine');
});

test('e2e: a search no longer finds a field that a patch removed', async t => {
  if (skipIfNoDocker(t)) return;
  const found = async () => (await ctx.adapter.getListByParams({}, {search: 'plasma', limit: 10})).data.map(({name}) => name);
  for (const [patch, options] of [
    [{}, {delete: ['climate']}],
    [{climate: null}, undefined]
  ]) {
    await ctx.adapter.put({name: 'Mirror', climate: 'Plasma storms'}, {force: true});
    t.deepEqual(await found(), ['Mirror']);
    await ctx.adapter.patch({name: 'Mirror'}, patch, options);
    t.deepEqual(await found(), []);
  }
  await ctx.adapter.delete({name: 'Mirror'});
});

// --- write / read round-trip ---

test('e2e: post creates new item; second post throws ConditionalCheckFailed', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.post({name: 'NewPlanet', climate: 'mild'});
  const item = await ctx.adapter.getByKey({name: 'NewPlanet'});
  t.equal(item.climate, 'mild');

  let err;
  try {
    await ctx.adapter.post({name: 'NewPlanet', climate: 'other'});
  } catch (e) {
    err = e;
  }
  t.ok(err, 'second post failed');
  t.equal(err.name, 'ConditionalCheckFailedException');

  await ctx.adapter.delete({name: 'NewPlanet'});
});

test('e2e: put with force overwrites', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.put({name: 'Tatooine', climate: 'replaced'}, {force: true});
  const after = await ctx.adapter.getByKey({name: 'Tatooine'});
  t.equal(after.climate, 'replaced');
  t.equal(after.diameter, undefined, 'old fields gone');
  // restore
  const original = planets.find(p => p.name === 'Tatooine');
  await ctx.adapter.put(original, {force: true});
});

test('e2e: put without force fails when item missing', async t => {
  if (skipIfNoDocker(t)) return;
  let err;
  try {
    await ctx.adapter.put({name: 'NotThere', climate: 'whatever'});
  } catch (e) {
    err = e;
  }
  t.ok(err);
  t.equal(err.name, 'ConditionalCheckFailedException');
});

test('e2e: patch updates existing fields and removes via delete option', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.patch({name: 'Hoth'}, {gravity: '1.5g'}, {delete: ['surface_water']});
  const item = await ctx.adapter.getByKey({name: 'Hoth'});
  t.equal(item.gravity, '1.5g');
  t.equal(item.surface_water, undefined, 'surface_water removed');
  // restore
  const original = planets.find(p => p.name === 'Hoth');
  await ctx.adapter.put(original, {force: true});
});

test('e2e: delete is idempotent (DDB does not error on missing)', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.delete({name: 'AlreadyGone'});
  t.pass('no error thrown');
});

// --- mass ops ---

test('e2e: getAllByParams paginates', async t => {
  if (skipIfNoDocker(t)) return;
  const r = await ctx.adapter.getAllByParams({}, {offset: 0, limit: 10});
  t.equal(r.data.length, 10);
  t.equal(r.offset, 0);
  t.equal(r.limit, 10);
  t.equal(r.total, planets.length, 'total reflects all planets');
});

test('e2e: getAllByParams with offset', async t => {
  if (skipIfNoDocker(t)) return;
  const r = await ctx.adapter.getAllByParams({}, {offset: 5, limit: 5});
  t.equal(r.data.length, 5);
  t.equal(r.offset, 5);
});

test('e2e: getAllByParams needTotal:false omits total', async t => {
  if (skipIfNoDocker(t)) return;
  const r = await ctx.adapter.getAllByParams({}, {offset: 0, limit: 5, needTotal: false});
  t.equal(r.data.length, 5);
  t.equal(r.total, undefined);
});

test('e2e: iterateListByParams reads every page', async t => {
  if (skipIfNoDocker(t)) return;
  const names = new Set();
  for await (const planet of ctx.adapter.iterateListByParams({TableName: ctx.tableName, Limit: 7})) names.add(planet.name);
  t.equal(names.size, planets.length, 'every planet, across pages of 7');
});

test('e2e: deleteByKeys removes specified items', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.putAll([
    {name: 'tmp1', x: 1},
    {name: 'tmp2', x: 2},
    {name: 'tmp3', x: 3}
  ]);
  const r = await ctx.adapter.deleteByKeys([{name: 'tmp1'}, {name: 'tmp2'}, {name: 'tmp3'}]);
  t.equal(r.processed, 3);
  const check = await ctx.adapter.getByKey({name: 'tmp1'});
  t.equal(check, undefined);
});

// --- Raw bypass ---

test('e2e: post(raw(item)) bypasses prepare and writes verbatim', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.post(raw({name: 'RawWrite', _internal: 'kept'}));
  const item = await ctx.adapter.getByKey({name: 'RawWrite'}, undefined, {reviveItems: false});
  t.ok(item instanceof Raw);
  t.equal(item.item._internal, 'kept');
  await ctx.adapter.delete({name: 'RawWrite'});
});

// --- transaction auto-upgrade ---

test('e2e: checkConsistency triggers TransactWriteItems', async t => {
  if (skipIfNoDocker(t)) return;
  await ctx.adapter.put({name: 'Parent', children: 0}, {force: true});
  const childAdapter = new Adapter({
    client: ctx.docClient,
    table: ctx.tableName,
    keyFields: ['name'],
    hooks: {
      checkConsistency: async _batch => [
        {
          action: 'check',
          params: {
            TableName: ctx.tableName,
            Key: {name: 'Parent'},
            ConditionExpression: 'attribute_exists(#k0)',
            ExpressionAttributeNames: {'#k0': 'name'}
          }
        }
      ]
    }
  });
  await childAdapter.post({name: 'Child1'});
  const child = await ctx.adapter.getByKey({name: 'Child1'});
  t.ok(child, 'child created');

  await ctx.adapter.delete({name: 'Parent'});
  let err;
  try {
    await childAdapter.post({name: 'Child2'});
  } catch (e) {
    err = e;
  }
  t.ok(err, 'consistency check failed without parent');
  t.matchString(err.name, /TransactionCanceledException|ConditionalCheckFailedException/);

  await ctx.adapter.delete({name: 'Child1'});
});

// --- getByIndex: a row by an alternate key ---

test('e2e: getByIndex finds a row through a keys-only and a full-projection GSI', async t => {
  if (skipIfNoDocker(t)) return;
  const table = 'users-' + Math.random().toString(36).slice(2, 8);
  await ctx.client.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
      AttributeDefinitions: [
        {AttributeName: 'id', AttributeType: 'S'},
        {AttributeName: 'email', AttributeType: 'S'},
        {AttributeName: 'handle', AttributeType: 'S'}
      ],
      GlobalSecondaryIndexes: [
        {IndexName: 'by-email', KeySchema: [{AttributeName: 'email', KeyType: 'HASH'}], Projection: {ProjectionType: 'KEYS_ONLY'}},
        {IndexName: 'by-handle', KeySchema: [{AttributeName: 'handle', KeyType: 'HASH'}], Projection: {ProjectionType: 'ALL'}}
      ]
    })
  );
  try {
    const users = new Adapter({
      client: ctx.docClient,
      table,
      keyFields: ['id'],
      indices: {
        'by-email': {type: 'gsi', pk: 'email', projection: 'keys-only', indirect: true},
        'by-handle': {type: 'gsi', pk: 'handle'}
      }
    });
    await users.putItems([
      {id: 'u1', email: 'ann@example.com', handle: 'ann', city: 'Austin'},
      {id: 'u2', email: 'bob@example.com', handle: 'bob', city: 'Boston'},
      {id: 'u3', email: 'shared@example.com', handle: 'cy', city: 'Chicago'},
      {id: 'u4', email: 'shared@example.com', handle: 'di', city: 'Denver'}
    ]);

    const ann = await users.getByIndex('by-email', {email: 'ann@example.com'});
    t.deepEqual(ann, {id: 'u1', email: 'ann@example.com', handle: 'ann', city: 'Austin'}, 'keys-only index: the whole row from the base table');
    const bob = await users.getByIndex('by-email', {email: 'bob@example.com'}, ['city']);
    t.deepEqual(bob, {city: 'Boston'}, 'fields apply to the base-table read');
    const cy = await users.getByIndex('by-handle', {handle: 'cy'});
    t.equal(cy.city, 'Chicago', 'full-projection index: one read');
    t.equal(await users.getByIndex('by-email', {email: 'nobody@example.com'}), undefined, 'no match');

    let err;
    try {
      await users.getByIndex('by-email', {email: 'shared@example.com'});
    } catch (e) {
      err = e;
    }
    t.equal(err?.name, 'IndexKeyNotUnique', 'two rows share the email');

    const annByEmail = {
      IndexName: 'by-email',
      KeyConditionExpression: '#e = :e',
      ExpressionAttributeNames: {'#e': 'email'},
      ExpressionAttributeValues: {':e': 'ann@example.com'}
    };
    await users.cloneListByParams(annByEmail, item => ({...item, id: 'u5', email: 'eve@example.com'}));
    t.deepEqual(await users.getByKey({id: 'u5'}), {id: 'u5', email: 'eve@example.com', handle: 'ann', city: 'Austin'}, 'a clone copies the whole row');
    await users.editListByParams(annByEmail, item => ({...item, city: item.city + ', TX'}));
    t.equal((await users.getByKey({id: 'u1'})).city, 'Austin, TX', 'an edit sees the whole row');
    await users.moveListByParams(annByEmail, item => ({...item, id: 'u6'}));
    t.deepEqual(await users.getByKey({id: 'u6'}), {id: 'u6', email: 'ann@example.com', handle: 'ann', city: 'Austin, TX'}, 'a move keeps the whole row');
    t.equal(await users.getByKey({id: 'u1'}), undefined, 'and removes its source');
  } finally {
    await ctx.client.send(new DeleteTableCommand({TableName: table}));
  }
});

const VERSIONED = {keyFields: ['name'], technicalPrefix: '_', versionField: '_v'};

const errorOf = async promise => {
  try {
    await promise;
  } catch (err) {
    return err.name;
  }
  return null;
};

test('e2e: versionField: a patch at a version never brings a deleted item back', async t => {
  if (skipIfNoDocker(t)) return;
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, ...VERSIONED});
  const key = {name: 'deleted-patch'};
  await adapter.post({...key, mass: 1, crew: 'x'});
  t.equal(await errorOf(adapter.patch(key, {mass: 2}, {expectedVersion: 7})), 'ConditionalCheckFailedException', 'another version');
  t.equal(await errorOf(adapter.patch(key, {mass: 2}, {expectedVersion: 1})), null, 'the version');
  t.deepEqual(await adapter.getByKey(key), {...key, mass: 2, crew: 'x', _v: 2});

  await adapter.delete(key);
  t.equal(await errorOf(adapter.patch(key, {mass: 3}, {expectedVersion: 2})), 'ConditionalCheckFailedException');
  t.equal(await adapter.getByKey(key), undefined);
});

test('e2e: versionField: an edit never brings a deleted item back', async t => {
  if (skipIfNoDocker(t)) return;
  const plain = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  // The hook runs between the read of an edit and its write.
  const checkConsistency = async ({params}) => {
    await plain.delete(params.Key);
    return null;
  };
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, ...VERSIONED, hooks: {checkConsistency}});
  for (const stored of [
    {name: 'deleted-edit', mass: 1, _v: 4},
    {name: 'deleted-edit', mass: 1}
  ]) {
    const key = {name: stored.name};
    const edit = item => ({...item, mass: 2});
    await plain.put(stored, {force: true});
    t.equal(await errorOf(adapter.edit(key, edit)), 'ConditionalCheckFailedException', JSON.stringify(stored));
    t.equal(await plain.getByKey(key), undefined);

    await plain.put(stored, {force: true});
    const byKey = {
      KeyConditionExpression: '#n = :n',
      ExpressionAttributeNames: {'#n': 'name'},
      ExpressionAttributeValues: {':n': stored.name}
    };
    const r = await adapter.editListByParams({TableName: ctx.tableName, ...byKey}, edit);
    t.deepEqual(
      r.conflicts.map(({key}) => key),
      [key]
    );
    t.equal(await plain.getByKey(key), undefined);
  }
});

test('e2e: versionField: edits an item written before it was declared', async t => {
  if (skipIfNoDocker(t)) return;
  const plain = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, ...VERSIONED});
  const key = {name: 'unversioned'};
  await plain.put({...key, mass: 1}, {force: true});
  t.equal(await errorOf(adapter.edit(key, item => ({...item, mass: 2}))), null);
  t.deepEqual(await adapter.getByKey(key), {...key, mass: 2, _v: 1}, 'and gives it a version');
  await adapter.delete(key);
});

test('e2e: versionField: an edit with readFields checks the version', async t => {
  if (skipIfNoDocker(t)) return;
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, ...VERSIONED});
  const key = {name: 'projected'};
  await adapter.post({...key, mass: 1, crew: 'x'});
  for (const [readFields, mass] of [
    [['mass'], 2],
    [['mass', '_v'], 3]
  ]) {
    t.equal(await errorOf(adapter.edit(key, item => ({...item, mass}), {readFields})), null, readFields.join());
    t.deepEqual(await adapter.getByKey(key), {...key, mass, crew: 'x', _v: mass});
  }
  await adapter.delete(key);
});

test('e2e: edit holds to its conditions', async t => {
  if (skipIfNoDocker(t)) return;
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  const key = {name: 'guarded'};
  const stored = {...key, owner: 'ann', mass: 1, crew: 'x'};
  const owned = value => ({conditions: [{path: 'owner', op: '=', value}]});
  const heavier = item => ({...item, mass: item.mass + 1});
  await adapter.put(stored, {force: true});

  t.equal(await errorOf(adapter.edit(key, heavier, owned('bob'))), 'ConditionalCheckFailedException');
  t.deepEqual(await adapter.getByKey(key), stored, 'refused');
  t.equal(await errorOf(adapter.edit(key, heavier, owned('ann'))), null);
  t.deepEqual(await adapter.getByKey(key), {...stored, mass: 2});

  const byKey = {
    TableName: ctx.tableName,
    KeyConditionExpression: '#n = :n',
    ExpressionAttributeNames: {'#n': 'name'},
    ExpressionAttributeValues: {':n': key.name}
  };
  t.equal((await adapter.editListByParams(byKey, heavier, owned('bob'))).skipped, 1);
  t.equal((await adapter.editListByParams(byKey, heavier, owned('ann'))).processed, 1);

  const renamed = item => ({...item, name: 'guarded-2'});
  t.equal(await errorOf(adapter.edit(key, renamed, {allowKeyChange: true, ...owned('bob')})), 'TransactionCanceledException');
  t.equal(await adapter.getByKey({name: 'guarded-2'}), undefined, 'a refused move writes no copy');
  t.equal(await errorOf(adapter.edit(key, renamed, {allowKeyChange: true, ...owned('ann')})), null);
  t.deepEqual(await adapter.getByKey({name: 'guarded-2'}), {...stored, name: 'guarded-2', mass: 3});
  await adapter.delete({name: 'guarded-2'});
});

test('e2e: an edit that becomes a move copies the row as it is at the move', async t => {
  if (skipIfNoDocker(t)) return;
  const plain = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  const key = {name: 'moving'};
  const target = {name: 'moved'};
  const renamed = item => ({...item, ...target});

  await plain.put({...key, mass: 1, crew: 'x'}, {force: true});
  await plain.edit(key, renamed, {allowKeyChange: true, readFields: ['name']});
  t.deepEqual(await plain.getByKey(target), {...target, mass: 1, crew: 'x'}, 'readFields drops nothing from the copy');
  await plain.delete(target);

  for (const declaration of [{keyFields: ['name']}, VERSIONED]) {
    await new Adapter({client: ctx.docClient, table: ctx.tableName, ...declaration}).put({...key, mass: 1}, {force: true});
    let reads = 0;
    const client = {
      send: async command => {
        const result = await ctx.docClient.send(command);
        if (command.constructor.name === 'GetCommand' && ++reads === 1) await plain.patch(key, {mass: 5});
        return result;
      }
    };
    await new Adapter({client, table: ctx.tableName, ...declaration}).edit(key, renamed, {allowKeyChange: true});
    t.equal((await plain.getByKey(target)).mass, 5, 'a change after the first read is kept');
    await plain.delete(target);
  }
});

const compositeTable = table => ({
  TableName: table,
  BillingMode: 'PAY_PER_REQUEST',
  KeySchema: [
    {AttributeName: 'state', KeyType: 'HASH'},
    {AttributeName: '_sk', KeyType: 'RANGE'}
  ],
  AttributeDefinitions: [
    {AttributeName: 'state', AttributeType: 'S'},
    {AttributeName: '_sk', AttributeType: 'S'}
  ]
});

test('e2e: composite keys: an edit of a list that becomes a move takes the row it read', async t => {
  if (skipIfNoDocker(t)) return;
  const table = 'places-' + Math.random().toString(36).slice(2, 8);
  await ctx.client.send(new CreateTableCommand(compositeTable(table)));
  try {
    const adapter = new Adapter({client: ctx.docClient, table, keyFields: ['state', 'city'], structuralKey: '_sk', technicalPrefix: '_'});
    const parent = {state: 'TX', capital: 'Austin'};
    const renamed = item => ({...item, city: 'Big D'});
    const list = () => {
      const params = adapter.buildKey({state: 'TX'});
      params.TableName = table;
      return params;
    };
    await adapter.put(parent, {force: true});
    await adapter.put({state: 'TX', city: 'Dallas', mass: 1}, {force: true});

    const r = await adapter.editListByParams(list(), renamed, {allowKeyChange: true});
    t.equal(r.processed, 1);
    t.deepEqual(await adapter.getByKey({state: 'TX'}), parent, 'the parent stays');
    t.equal(await adapter.getByKey({state: 'TX', city: 'Dallas'}), undefined, 'the source is gone');
    t.deepEqual(await adapter.getByKey({state: 'TX', city: 'Big D'}), {state: 'TX', city: 'Big D', mass: 1});
  } finally {
    await ctx.client.send(new DeleteTableCommand({TableName: table}));
  }
});

test('e2e: descending and keysOnly on lists from params', async t => {
  if (skipIfNoDocker(t)) return;
  const table = 'cities-' + Math.random().toString(36).slice(2, 8);
  await ctx.client.send(new CreateTableCommand(compositeTable(table)));
  try {
    const adapter = new Adapter({client: ctx.docClient, table, keyFields: ['state', 'city'], structuralKey: '_sk', technicalPrefix: '_'});
    const cities = ['Austin', 'Dallas', 'El Paso', 'Waco'];
    await adapter.putItems(cities.map((city, mass) => ({state: 'TX', city, mass})));
    const reversed = cities.toReversed();

    const page = await adapter.getListUnder({state: 'TX'}, {descending: true, keysOnly: true, offset: 1, limit: 2});
    t.deepEqual(page.data, [
      {state: 'TX', city: 'El Paso'},
      {state: 'TX', city: 'Dallas'}
    ]);
    t.equal(page.total, 4);

    const params = {...adapter.buildKey({state: 'TX'}), TableName: table};
    const first = await adapter.getPageByParams(params, {descending: true, limit: 3});
    const rest = await adapter.getPageByParams(params, {descending: true, limit: 3, cursor: first.cursor});
    t.deepEqual(
      [...first.data, ...rest.data].map(({city}) => city),
      reversed
    );

    const seen = [];
    for await (const {city} of adapter.iterateListUnder({state: 'TX'}, {descending: true})) seen.push(city);
    t.deepEqual(seen, reversed);

    t.equal((await adapter.getListByParams({}, {descending: true})).data.length, 4, 'a Scan has no order to reverse');
  } finally {
    await ctx.client.send(new DeleteTableCommand({TableName: table}));
  }
});

test('e2e: clone takes a condition on its destination in params', async t => {
  if (skipIfNoDocker(t)) return;
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  await adapter.put({name: 'source', mass: 1}, {force: true});
  await adapter.put({name: 'target', mass: 0, locked: true}, {force: true});
  const toTarget = item => ({...item, name: 'target'});
  const params = {ConditionExpression: '#l = :l', ExpressionAttributeNames: {'#l': 'locked'}, ExpressionAttributeValues: {':l': false}};

  t.equal(await errorOf(adapter.clone({name: 'source'}, toTarget, {force: true, params})), 'ConditionalCheckFailedException');
  await adapter.patch({name: 'target'}, {locked: false});
  t.equal(await errorOf(adapter.clone({name: 'source'}, toTarget, {force: true, params})), null);
  t.deepEqual(await adapter.getByKey({name: 'target'}), {name: 'target', mass: 1});
  await adapter.deleteByKeys([{name: 'source'}, {name: 'target'}]);
});

test('e2e: edit and move take a condition on their item in params', async t => {
  if (skipIfNoDocker(t)) return;
  const adapter = new Adapter({client: ctx.docClient, table: ctx.tableName, keyFields: ['name']});
  const key = {name: 'held'};
  await adapter.put({...key, mass: 1}, {force: true});
  const massIs = value => ({params: {ConditionExpression: '#m = :m', ExpressionAttributeNames: {'#m': 'mass'}, ExpressionAttributeValues: {':m': value}}});
  const heavier = item => ({...item, mass: item.mass + 1});
  const renamed = item => ({...item, name: 'held-2'});

  t.equal(await errorOf(adapter.edit(key, heavier, massIs(7))), 'ConditionalCheckFailedException');
  t.equal(await errorOf(adapter.edit(key, heavier, massIs(1))), null);
  t.equal(await errorOf(adapter.move(key, renamed, massIs(7))), 'TransactionCanceledException');
  t.deepEqual(await adapter.getByKey(key), {...key, mass: 2});
  t.equal(await errorOf(adapter.move(key, renamed, massIs(2))), null);
  t.deepEqual(await adapter.getByKey({name: 'held-2'}), {name: 'held-2', mass: 2});
  await adapter.delete({name: 'held-2'});
});
