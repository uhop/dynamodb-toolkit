// Route coverage: the shared REST wire contract exercised through the node:http
// handler. Handler-specific behavior (HEAD, the body reader, the 405 for an
// unknown route shape) lives in test-rest-core.js.

import {runRestContract, wrapWebResponse} from './helpers/rest-contract.js';
import {PORTS} from './helpers/rest-ports.js';

runRestContract('handler', (adapter, fn) => PORTS.handler(adapter, {}, call => fn(async (path, init) => wrapWebResponse(await call(path, init)))));
