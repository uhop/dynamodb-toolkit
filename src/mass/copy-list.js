// @ts-self-types="./copy-list.d.ts"
// Copy items matching a query/scan, applying mapFn to each.

import {readList} from './read-list.js';
import {writeItems} from './write-items.js';

const identity = x => x;

export const copyList = async (client, params, mapFn = identity, retry) => {
  const tableName = params.TableName;
  let p = params,
    processed = 0;
  while (p) {
    p = await readList(client, p, async data => {
      const items = /** @type {Record<string, unknown>[]} */ (data.Items || []);
      if (items.length) processed += await writeItems(client, tableName, items, mapFn, retry);
    });
  }
  return processed;
};
