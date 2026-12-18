// @ts-self-types="./build-mass-options.d.ts"
// Build the options of a mass route's list method: the request's scope
// (`filter` / `search` / `fields`) with `?max-items` / `?resume`.

import {parseMassOptions} from '../parsers/parse-mass-options.js';

export const buildMassOptions = (query, listOptions) => {
  // A blank search reads as no search, which would leave the operation unscoped.
  if (query.search !== undefined && !listOptions.search) {
    throw Object.assign(new Error("Blank 'search' parameter on a mass operation. Give it a value, or drop it."), {
      status: 400,
      code: 'BadSearch'
    });
  }
  return {...listOptions, ...parseMassOptions(query)};
};
