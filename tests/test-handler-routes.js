// Route coverage: the shared REST wire contract exercised through the node:http
// handler. Handler-specific behavior (HEAD, the body reader, the 405 for an
// unknown route shape) lives in test-rest-core.js.

import {runRestContract} from './helpers/rest-contract.js';
import {PORTS} from './helpers/rest-ports.js';

runRestContract('handler', (adapter, fn) => PORTS.handler(adapter, {}, fn));
