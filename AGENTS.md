# AGENTS.md — dynamodb-toolkit (v3)

> `dynamodb-toolkit` is a zero-runtime-dependency, ESM-only micro-library for AWS DynamoDB. v3 builds on the AWS JS SDK v3 (`@aws-sdk/client-dynamodb` + `@aws-sdk/lib-dynamodb`). It ships an `Adapter` class with a **declarative schema** (composite `keyFields` + `structuralKey`, `indices`, `typeLabels`/`typeDiscriminator`/`typeField`, `technicalPrefix`, `filterable`, `searchable`, `versionField`, `createdAtField`, `relationships`, `descriptorKey`), expression builders, batch + transaction helpers with cancellation-reason introspection, resumable mass operations with cascade primitives, optimistic concurrency + scope-freeze, symmetric marshallers, a framework-agnostic REST core, a `node:http` handler, framework adapters (Express / Koa / Fetch / AWS Lambda) as subpath exports, and table-provisioning helpers + CLI.

For published API docs see the [wiki](https://github.com/uhop/dynamodb-toolkit/wiki). The design documents of v3 through 3.7, with the rationale and the rejected alternatives, left the repository once they were built: read them [at commit `7e72ccf`](https://github.com/uhop/dynamodb-toolkit/tree/7e72ccf5bb2f0545e6bb33dacbd8218e6a33d4de/dev-docs). They are history, and the code and the wiki are current.

## Setup

This project uses a git submodule for the wiki:

```bash
git clone --recursive https://github.com/uhop/dynamodb-toolkit.git
cd dynamodb-toolkit
npm install
```

If you cloned without `--recursive`, run `git submodule update --init` to populate `wiki/`.

## Commands

| Command                             | What it does                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `npm install`                       | Install dependencies                                                                                  |
| `npm test`                          | Run unit + integration suite via tape-six on Node (no Docker required)                                |
| `npm run test:e2e`                  | Run end-to-end suite against DynamoDB Local (requires Docker)                                         |
| `npm run test:deno`                 | Manual — same suite under Deno (excluding `.cjs` tests)                                               |
| `npm run test:bun`                  | Manual — same suite under Bun (excluding `.cjs` tests)                                                |
| `npm run ts-test`                   | Run TypeScript test files (`tests/test-*.*ts`) via tape-six's native `.ts` support (Node 22+)         |
| `npm run ts-check`                  | Strict `tsc --noEmit` over `.ts` / `.d.ts` files                                                      |
| `npm run js-check`                  | `tsc --project tsconfig.check.json` — JS lint via type-checker (catches unused vars, undeclared refs) |
| `npm run lint` / `npm run lint:fix` | Prettier check / fix                                                                                  |
| `npx dynamodb-toolkit <subcommand>` | CLI wrapper over the `/provisioning` helpers: `plan-table` / `ensure-table` / `verify-table`          |

There is no separate build step. The published tarball ships `src/` + `bin/` as-is.

## Project structure

```
dynamodb-toolkit/
├── src/                             # Published code (ESM .js + .d.ts sidecars)
│   ├── index.js / index.d.ts        # Main entry — re-exports Adapter, Raw, raw,
│   │                                #   stampCreatedAtISO, stampCreatedAtEpoch,
│   │                                #   TransactionLimitExceededError + the 9 domain errors,
│   │                                #   sleep / seq / random, type surfaces
│   ├── adapter/                     # Adapter class, hooks composition + built-in
│   │                                #   prepare/revive/prepareKey steps, transaction-upgrade dispatcher
│   ├── expressions/                 # buildUpdate, addProjection, buildSearch,
│   │                                #   buildFilterByExample, buildCondition,
│   │                                #   buildKeyCondition, cleanParams, cloneParams
│   ├── batch/                       # applyBatch, applyTransaction, explainTransactionCancellation,
│   │                                #   getBatch, getTransaction, backoff, TRANSACTION_LIMIT
│   ├── mass/                        # paginateList, cursorList, iterateList, iterateItems, readList,
│   │                                #   readListGetItems, readByKeys, writeItems, deleteByKeys,
│   │                                #   deleteList, copyList, moveList, getTotal, encodeCursor,
│   │                                #   decodeCursor, mergeMapFn; run-paged.js (internal, not exported)
│   │                                #   (legacy aliases: readListByKeys, readOrderedListByKeys,
│   │                                #    deleteListByKeys, writeList — warnOnce, removed in a future minor)
│   ├── paths/                       # getPath, setPath, deletePath, applyPatch,
│   │                                #   normalizeFields, subsetObject
│   ├── rest-core/                   # Framework-agnostic REST: parsers/, builders/, policy
│   │                                #   Parsers: parseFields, parseSort, parseFilter (Option W),
│   │                                #   parseSearch, parsePatch, parseNames, parsePaging,
│   │                                #   parseFlag, parseCursor, parseMassOptions, coerceStringQuery
│   │                                #   Builders: buildEnvelope, buildMassResult, buildErrorBody, paginationLinks,
│   │                                #   buildListOptions, resolveSort, stripMount, validateWriteBody
│   ├── handler/                     # node:http (req, res) handler + matchRoute + readJsonBody
│   ├── http/                        # Framework adapters (public subpaths keep short names:
│   │   │                            #   dynamodb-toolkit/express → src/http/express/)
│   │   ├── engine.js                # Shared neutral-result engine — handlers + dispatch
│   │   ├── express/                 # createExpressAdapter — Express 4/5 middleware
│   │   ├── koa/                     # createKoaAdapter — Koa 2/3 middleware
│   │   ├── fetch/                   # createFetchAdapter — (Request) => Promise<Response>
│   │   └── lambda/                  # createLambdaAdapter — API GW v1/v2, Function URL, ALB
│   │                                #   + local.js: createNodeListener / createFetchBridge
│   ├── hooks/                       # stampCreatedAtISO / stampCreatedAtEpoch prepare-hook factories
│   ├── marshalling/                 # Marshaller<TRuntime, TStored> pairs: dateISO, dateEpoch, url
│   │                                #   + marshallMap / unmarshallMap for Map ⇔ plain object
│   ├── provisioning/                # planTable, ensureTable, verifyTable, diffTable,
│   │                                #   descriptor helpers (buildDescriptorSnapshot, compareDescriptor, readDescriptor,
│   │                                #   writeDescriptor, descriptorRecordKey, DESCRIPTOR_VERSION),
│   │                                #   lower-level primitives (buildCreateTableInput, buildAddGsiInput, planAddOnly,
│   │                                #   describeTable, executePlan, extractDeclaration)
│   ├── errors.js / errors.d.ts      # ToolkitError base + domain subclasses
│   ├── raw.js / raw.d.ts            # Raw<T> bypass marker + raw() helper
│   └── sleep.js / seq.js / random.js (+ sidecars)
├── bin/
│   └── dynamodb-toolkit.js          # CLI wrapper — plan-table / ensure-table / verify-table
├── tests/
│   ├── test-*.js                    # Unit + mock-based integration (default `npm test`)
│   ├── test-*.cjs                   # `require('dynamodb-toolkit')` smoke (Node-only)
│   ├── test-typed.ts                # Consumer-facing typings smoke (ts-test)
│   ├── e2e/                         # End-to-end against DynamoDB Local (`npm run test:e2e`)
│   ├── helpers/                     # withServer, dynamodb-local, matchCommand, makeMockClient
│   └── fixtures/                    # planets, table-schema
├── examples/
│   └── car-rental/                  # Runnable hierarchical-use-case walkthrough (`.js` + `.ts` mirror)
└── wiki/                            # Published wiki — git submodule
```

The published tarball ships **`src/`, `bin/`, `README.md`, `LICENSE`, `llms.txt`, `llms-full.txt`, `package.json`**. Tests, AI rule files, examples, and wiki stay out (verify with `npm pack --dry-run`).

## Code style

- **ESM only** — `import` / `export`, `"type": "module"` in `package.json`. No CommonJS, no transpiler.
- **`.js` + hand-written `.d.ts` sidecars** — not true TypeScript. Both files live next to each other (`foo.js` ↔ `foo.d.ts`). The `.d.ts` is the sole source of types and docs; every `.js` opens with `// @ts-self-types="./foo.d.ts"`. `.js` files carry no JSDoc except the inline `/** @type */` / `/** @returns */` annotations the implementation needs to type-check.
- **Node 20+** target. Also runs on the latest Bun and Deno.
- **No `node:*` runtime imports in `src/`.** Type-only `import type {...} from 'node:http'` in `.d.ts` is fine. `tests/` and `bin/` may use `node:*`.
- **No `any` in `.d.ts`.** Use proper shapes or `unknown`.
- **Arrow functions + FP style preferred** for standalone helpers; classes only for long-lived state (`Adapter`, `Raw`, error classes).
- **Prettier** enforces formatting (`.prettierrc`). Run `npm run lint:fix` before commits.
- **No narrating comments.** Comment only the _why_ (a non-trivial decision or constraint, an algorithm reference, required JSDoc), as a short marker. Never narrate _what_ the code does.
- **Two tsconfig files:** `tsconfig.json` strict (for `.d.ts` sidecars), `tsconfig.check.json` lenient + `checkJs` (catches unused vars / undeclared refs in `.js`).
- **Pre-increment when the value is discarded** (`++i` / `--i` not `i++` / `i--`).
- **GIGO, no runtime arg-shape validation.** The TS types are the contract: don't add `typeof x !== 'function'` guards for TS-typed arguments.

## Architecture

→ See [ARCHITECTURE.md](./ARCHITECTURE.md) for the standalone architecture reference (module map, write/read-path invariants, layout).

`Adapter` is the composition root over orthogonal modules. It owns long-lived state (client, table, declarative schema, hooks) and delegates the work to the sub-exports.

### Declarative schema (3.2–3.7)

Beyond `{client, table, keyFields}`, an Adapter declaration can include:

- **Composite keys** — `keyFields: [{name, type, width?}, ...]` + `structuralKey: {name, separator?}`. Built-in `prepare` composes the joined sort-key attribute; built-in `prepareKey` composes it on the read path. `width` is required on `{type: 'number'}` components in a composite (zero-padding preserves lexicographic order).
- **Indices** — `indices: {<name>: {type: 'gsi'|'lsi', pk?, sk?, projection?, sparse?, indirect?}}`. The legacy `indirectIndices` shorthand is still accepted and normalised into this shape. `sparse: true` declares sparse-by-absence (the built-in prepare drops an `undefined` or `null` index key on full writes; the `{onlyWhen}` form is retracted); `indirect: true` triggers the second-hop `BatchGetItem` pattern on keys-only GSIs.
- **Type tags** — `typeLabels: [...]`, `typeDiscriminator: 'kind'`, `typeField: 'kind'`. `adapter.typeOf(item)` resolves via discriminator → depth-based label → depth number. `typeField` + built-in prepare auto-stamps `typeOf(item)` on every full write.
- **Technical prefix** — `technicalPrefix: '_'`. Built-in `prepare` rejects user items that intrude into the prefixed namespace; built-in `revive` strips prefixed fields (except `versionField` / `createdAtField` which round-trip).
- **Filterable allowlist** — `filterable: {<field>: [...ops]}` or `{<field>: {ops, type}}`. `adapter.applyFilter(params, clauses)` compiles parsed `<op>-<field>=<value>` URL clauses, auto-promoting the clauses on the target's key (`eq` on pk; one of `eq`/`beg`/`btw`/`lt`/`le`/`gt`/`ge` on sk, or `ge` with `le`) to `KeyConditionExpression` when the pk is fixed. A Query refuses any other clause on a key attribute (`BadFilterCombination`), and a Scan filters by all of them.
- **Searchable mirrors** — `searchable: {field: 1}` + `searchablePrefix: '_search-'`. Built-in `prepare` writes `<prefix>field = lowercase(value)` on every write; `?search=X` at the REST layer runs a substring filter over the mirrors.
- **Optimistic concurrency** — `versionField: '_v'`. Auto-init to `1` on `post`, auto-bump on every write, auto-condition on `put`/`patch`/`edit` (via `expectedVersion` option). Mass-op `editListByParams`, `patchListByParams`, `rename`, `moveAllUnder[By]`, `moveByKeys`, and `moveListByParams` bucket CCF-on-version-mismatch into `MassOpResult.conflicts` (a move removes its copy first; the two batch moves go item by item when `versionField` is declared); `move` conditions its transaction's source delete.
- **Scope-freeze** — `createdAtField: '_createdAt'`. Enables `options.asOf: Date|string|number` on mass ops, AND-merging `<field> <= :asOf` into the scan FilterExpression. Toolkit does NOT auto-write the field — wire `stampCreatedAtISO` / `stampCreatedAtEpoch` from `/hooks` into user `prepare`.
- **Cascade** — `relationships: {structural: true}` gates `deleteAllUnder` / `cloneAllUnder[By]` / `moveAllUnder[By]`. Leaf-first / root-first / two-phase-idempotent pagination via shared mass-op envelope.
- **Descriptor record** — `descriptorKey: '__adapter__'`. Provisioning writes a JSON snapshot of the declaration at this reserved row; `verifyTable` diffs it for drift that `DescribeTable` can't see. Auto-filtered from list ops.

Every declarative option is opt-in and additive. An Adapter with none of them has a single pk, identity hooks, and no built-in steps.

### Modules

- `expressions/` — `UpdateExpression` / `ProjectionExpression` / `FilterExpression` / `ConditionExpression` / `KeyConditionExpression`. Each builder allocates per-prefix counter-based aliases (`#upk`/`:upv`, `#kc`/`:kcv`, `#cd`/`:cdv`, `#sr`/`:flt`, `:fbe`, `#pj`, `#ff`/`:ffv`) through the shared internal `allocator.js` (`makeAllocator`; `buildSearch` keeps its index-based variant) so composing builders on the same `params` is collision-safe.
- `batch/` — chunked `BatchWriteItem` (25/call), single `TransactWriteItems` (100/call), `BatchGetItem` (100/call), `TransactGetItems`. `explainTransactionCancellation` maps `CancellationReasons` back to input descriptors for debugging. `backoff(from=50, to=20_000, finite?)` is the default; `RetryOptions` overrides it per call (`{options: {retry}}` sentinel), per mass helper (trailing arg), or per Adapter (`retry` option).
- `mass/` — paginated reads (offset `paginateList`, cursor `cursorList` — native `LastEvaluatedKey`), bulk-individual reads/writes/deletes (caller-supplied-set), list-op reads/writes/deletes (DB-produces-set). Resumable list-op variants return `MassOpResult` with `{processed, skipped, failed, conflicts, cursor?}`; cursor envelope versioned (`v: 1`). Category-driven naming: "List" in a helper name means DB-produces-set; bulk-individual helpers drop "List".
- `paths/` — nested-path get/set/delete/patch on plain JS objects. Prototype-safe (rejects `__proto__` / `constructor` / `prototype` segments).
- `rest-core/` — REST primitives (parsers + builders + policy). DoS-gated: `parsePaging.maxOffset` (100k default), `parseFields/Names.maxItems` (1000), `parseSearch.maxLength` (1024), `parseCursor` boundary validation, `validateWriteBody` for `{...body, ...key}` safety, null-prototype accumulators throughout, `confirmMassDelete` unscoped-delete guard. `parseFilter` (Option W): `?<op>-<field>=<value>`; ops `eq ne lt le gt ge in btw beg ct ex nx`; multi-value ops use first-char delimiter. `parseMassOptions` (`?max-items` / `?resume`) + `buildMassResult` carry resumable mass ops on the wire.
- `handler/` — `node:http` `(req, res) =>` handler, a port over `http/engine.js` like the framework adapters. It owns the `HEAD` response, the 405 for an unknown route shape (its `Allow` is empty), and the positional `exampleFromContext(query, body)`. `matchRoute` has the `HEAD → GET` auto-promote; byte-accurate `maxBodyBytes` (default 1 MiB), `readJsonBody` with streaming TextDecoder (~1× body size peak memory).
- `http/` — the shared neutral-result engine, and the framework adapters as ports over it (`http/engine.js`: the route handlers + dispatch over rest-core + `matchRoute`; routes live in one table, which dispatch, `OPTIONS`, and `Allow` read; handlers return `{type, status, headers?, body?}` results of kind `json` / `text` / `empty` / `error` and never touch a socket). Ports own only I/O translation + framework quirks; a route or a wire fix goes into the engine, once. With `versionField`, the engine sends an item's version as its `ETag` and turns `If-Match` into `expectedVersion` plus an existence condition; a refusal of such a write is a 412, where one with no precondition is a 409. Frameworks are duck-typed at runtime (zero runtime deps; `express` / `koa` and the `@types/*` packages are devDeps for tests + type checks). Public subpaths keep their short names (`dynamodb-toolkit/express` → `src/http/express/`). `http/lambda/local.js` carries the local-debug bridges (`createNodeListener`, `createFetchBridge`).
- `hooks/` — `stampCreatedAtISO` / `stampCreatedAtEpoch` prepare-hook factories (first-insert only; patches and round-tripped reads untouched).
- `marshalling/` — `Marshaller<TRuntime, TStored>` pairs. `dateISO`, `dateEpoch`, `url`, plus `marshallMap` / `unmarshallMap` for `Map` ⇔ plain object. Undefined / null pass through everywhere.
- `provisioning/` — ADD-only table lifecycle. `planTable` (read-only plan), `ensureTable` (plan + apply), `verifyTable` (diff + optional throw), descriptor read/write. IaC-agnostic: absent descriptor is neutral by default.

Each module is independently importable via the `exports` map; consumers can use them without instantiating `Adapter`.

### Write-path invariants

- **Every single-op write funnels through `dispatchWrite(client, batch, checks)`** (`src/adapter/transaction-upgrade.js`). Build descriptor → `hooks.checkConsistency(batch)` → `null` means single-Command fast path; any array (even `[]`) upgrades to `TransactWriteItems` with the main op plus the returned descriptors. Combined count > `TRANSACTION_LIMIT` (100) → `TransactionLimitExceededError`.
- **Every `make*` builder returns a discriminated `BatchDescriptor`** — `{action: 'get'|'check'|'put'|'patch'|'delete', params}` (plus `adapter` on `makeGet`). Compose with `applyTransaction` / `applyBatch` / `getBatch` / `getTransaction`.
- **Built-in prepare/revive/prepareKey steps** run before user hooks when the relevant declarative options are set (§ Declarative schema).
- **A mass op never runs wider than its options.** `_applyScope` is the one place `options.filter` / `options.search` / `options.asOf` become conditions, for the list reads and the `*ListByParams` mass methods; `_applyMassScope` refuses a `search` that adds no condition (`400 BadSearch`). `_buildListParams` applies neither, so a route passes the same options on to the method that takes its params (`buildMassOptions`).

### Read-path invariants

- **Indirect indices** (`indices[*].indirect: true` on a keys-only GSI) — reads Query the GSI for base-table keys, then `BatchGetItem` the base table with the caller's `fields` projection; `getByIndex` does the same for one row (`Query` with `Limit: 2`, then `GetItem`). Per-call opt-out via `{ignoreIndirection: true}`. `getByKey*` read primary keys only. The mass methods that write rows back (`cloneListByParams`, `moveListByParams`, `editListByParams`), and `patchListByParams` for their versions, take them from the base table through any declared index that isn't fully projected, `indirect` or not, a `BatchGetItem` at a time (`_runPagedRows`).
- **`iterateList` / `iterateListUnder` / `iterateListByParams`** are async generators over every page, through the same pipeline as `getPage`. They never hold more than one DynamoDB page, or 100 rows behind an indirect index.
- **`adapter.buildKey(values, {self?, partial?}?, params?)`** — `KeyConditionExpression` builder for hierarchical queries. Default children (every descendant, the row at `values` excluded); `{self: true}` adds the row at `values`; `{partial: 'X'}` narrows the next tier. Composite `keyFields` + `structuralKey` required for `{self}` / `{partial}`. `{indexName}` is reserved and throws.
- **`Raw<T>`** is the bypass marker. On writes a `Raw<T>` skips built-in prepare + user `prepare` + `validateItem`. On reads with `{reviveItems: false}`, results come back wrapped in `Raw<T>`.

### Errors

All domain errors extend `ToolkitError` (which extends `Error`). `err.name` matches the class name for non-`instanceof` discrimination. A request the client got wrong is a 4xx with a `code`, never a 500: malformed input throws with `status: 400`, and a refusal that depends on the adapter's declaration goes through `mapErrorStatus` by name to `policy.statusCodes.validation` (`validationError` in `adapter.js`). `tests/test-rest-bad-requests.js` holds the table for every port.

- `ConsistentReadOnGSIRejected` — `ConsistentRead: true` on a GSI (DynamoDB rejects).
- `NoIndexForSortField` — `?sort=<field>` has no matching declared index (toolkit does not in-memory-sort).
- `BadFilterField` / `BadFilterOp` — `<op>-<field>=` rejected at the allowlist.
- `KeyFieldChanged` — `edit()` mapFn touched a keyField without `{allowKeyChange: true}`.
- `CreatedAtFieldNotDeclared` — `asOf` used without `createdAtField`.
- `CascadeNotDeclared` — cascade primitive called without `relationships.structural`.
- `IndexKeyNotUnique` — `getByIndex` found more than one row under the index key.
- `TableVerificationFailed` — `verifyTable({throwOnMismatch})` detected drift.
- `TransactionLimitExceededError` — auto-upgraded transaction > 100 actions.

## User-defined extension points

Pass via the constructor `options.hooks` or override the corresponding methods on a subclass. User hooks compose **around** the built-in steps — the built-in runs first, the user hook sees its output.

| Hook                                | Default                         | When called                                                                                                              |
| ----------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `prepare(item, isPatch?)`           | identity                        | Before every non-`Raw` write. Built-in step (mirrors, structural key, typeField, version init) runs first.               |
| `prepareKey(key, index?)`           | identity                        | Before every keyed op. Built-in step (compose structural key from `keyFields`) runs first.                               |
| `prepareListInput(example, index?)` | `() => ({})`                    | Provides extra DynamoDB params for list/scan/query (KeyCondition, IndexName, …)                                          |
| `updateInput(input, op)`            | identity                        | Last-chance hook to mutate the SDK Command input before dispatch                                                         |
| `revive(rawItem, fields?)`          | `subsetObject(rawItem, fields)` | After every read. Built-in step (strip `technicalPrefix` fields; preserve `versionField` / `createdAtField`) runs first. |
| `validateItem(item, isPatch?)`      | `async () => {}`                | Async validator; throw to abort the write. Skipped for `Raw<T>` items.                                                   |
| `checkConsistency(batch)`           | `async () => null`              | Returns extra `make*` descriptors to bundle in the same `TransactWriteItems`                                             |

## Critical rules

- **Zero runtime dependencies.** Anything in `package.json` `dependencies` is wrong. The SDK is a `peerDependencies` entry; `tape-six` / `prettier` / `typescript` / `@types/node` / `@aws-sdk/*` (for local dev) are `devDependencies`.
- **Do not modify `wiki/`** unless explicitly asked — it's a separate git submodule. When asked, edit it on `master` (run `git -C wiki switch master` first when the submodule is on a detached HEAD); no feature branches. Eugene commits.
- **Do not self-commit to master / main** unless explicitly asked. Stage + report; Eugene commits.
- **Do not introduce a build step, transpiler, or bundler.** The package ships source as-is.
- **Do not import from `aws-sdk` (v2) anywhere.** v3 is built exclusively on `@aws-sdk/*`.
- **Do not import `node:*` modules at runtime in `src/`.** Type-only imports in `.d.ts` are fine. Tests and `bin/` may use `node:*` freely.
- **Run the full check matrix before claiming work is ready.** `npm run lint && npm run ts-check && npm run js-check && npm test && npm run test:bun && npm run test:deno` + `npm run ts-test`.

## Testing posture

- **Unit + integration (`npm test`)** uses tape-six with `node:test`'s `mock` API on `DynamoDBDocumentClient.prototype.send`. No Docker required. Covers expression builders, paths, batch/mass logic, Adapter CRUD via mocks.
- **End-to-end (`npm run test:e2e`)** spawns `amazon/dynamodb-local` via Docker, creates a randomly-suffixed table, exercises the full Adapter + REST handler + cascade primitives + provisioning against the real engine, then tears down. Skips when Docker is unavailable. The script sets `TAPE6_WORKER_START_TIMEOUT=60000` for Docker's startup.
- **Cross-runtime parity (`npm run test:bun` / `:deno`)** — same `.js` / `.mjs` suite, excludes `.cjs` smoke tests (CommonJS-from-ESM-sibling semantics differ by runtime). Node's test count exceeds Bun's and Deno's by the `.cjs` tests; that is expected.
- **Typed smoke test (`npm run ts-test`)** runs `tests/test-*.*ts` via tape-six's native `.ts` support (Node 22+ or Bun/Deno). Verifies consumer-facing typings still compile and execute against the published `.d.ts` sidecars.
- **No third-party HTTP testing libs.** REST e2e uses `tests/helpers/withServer.js` (a `node:http` lifecycle helper) plus the built-in `fetch`.
- **`t.throws` second arg must be a plain string.** The `tape-six` reporter crashes on a regex or a constructor.

## When reading the codebase

- [Design documents at `7e72ccf`](https://github.com/uhop/dynamodb-toolkit/tree/7e72ccf5bb2f0545e6bb33dacbd8218e6a33d4de/dev-docs) (history) — `v3-design` / `v3-survey` / `v3-plan` for the v3 rewrite, `hierarchical-use-case` / `hierarchical-implementation-plan` for the 3.2→3.6 declarative schema, and `plan-3.7.0` / `car-rental-feedback` / `ergonomics-review-3.6.0` for the 3.7.0 cleanup.
- `src/adapter/adapter.js` — composition root. Read before touching CRUD, mass ops, built-in prepare/revive, or transaction-upgrade flows.
- `src/adapter/transaction-upgrade.js` — `dispatchWrite` single-Command vs `TransactWriteItems` auto-upgrade.
- `src/http/engine.js` — the route pack behind every port. `src/handler/handler.js` — the `node:http` port. `src/handler/match-route.js` — route matching with HEAD→GET auto-promote.
- `src/expressions/` — expression builders. Start with `update.js` (patch + arrayOps), `condition.js` (declarative clause AST), `key-condition.js` (KCE primitive).
- `src/mass/` — start with `paginate-list.js`, `run-paged.js`, `cursor.js` for the resumable envelope.
- `src/rest-core/parsers/parse-filter.js` — Option W grammar.
- `src/provisioning/ensure-table.js` + `descriptor.js` — table lifecycle + schema snapshot.
- `bin/dynamodb-toolkit.js` — CLI wrapper over `planTable` / `ensureTable` / `verifyTable`.
- `examples/car-rental/` — runnable hierarchical-use-case walkthrough. Matches the wiki recipe book (Recipes index + per-pattern pages).
- Wiki at https://github.com/uhop/dynamodb-toolkit/wiki — published API reference (and a `v2.3-docs` git tag preserves the v2 documentation). Start at Home → Concepts → Key-and-field-design → Recipes.
