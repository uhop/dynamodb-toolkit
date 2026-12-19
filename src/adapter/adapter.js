// @ts-self-types="./adapter.d.ts"
// Adapter — composition root tying expressions, batch, mass, paths, and hooks together.

import {GetCommand, PutCommand, DeleteCommand, QueryCommand} from '@aws-sdk/lib-dynamodb';

import {Raw} from '../raw.js';
import {addProjection} from '../expressions/projection.js';
import {buildUpdate} from '../expressions/update.js';
import {buildCondition} from '../expressions/condition.js';
import {buildKeyCondition} from '../expressions/key-condition.js';
import {buildSearch} from '../expressions/search.js';
import {cleanParams} from '../expressions/clean-params.js';
import {cloneParams} from '../expressions/clone-params.js';
import {makeAllocator} from '../expressions/allocator.js';

import {applyBatch} from '../batch/apply-batch.js';
import {applyTransaction} from '../batch/apply-transaction.js';
import {BATCH_GET_LIMIT} from '../batch/get-batch.js';

import {paginateList} from '../mass/paginate-list.js';
import {cursorList} from '../mass/cursor-list.js';
import {iterateList} from '../mass/iterate-list.js';
import {readByKeys} from '../mass/read-by-keys.js';
import {writeItems} from '../mass/write-items.js';
import {mergeMapFn} from '../mass/map-fns.js';
import {deleteByKeys} from '../mass/delete-list.js';
import {runPaged} from '../mass/run-paged.js';

import {defaultHooks, restrictKey} from './hooks.js';
import {dispatchWrite} from './transaction-upgrade.js';
import {
  ConsistentReadOnGSIRejected,
  NoIndexForSortField,
  BadFilterField,
  BadFilterOp,
  KeyFieldChanged,
  CreatedAtFieldNotDeclared,
  CascadeNotDeclared,
  IndexKeyNotUnique
} from '../errors.js';

const MOVE_CHUNK = 12;

const withConsistentRead = (params, options) => (options?.consistent ? {...params, ConsistentRead: true} : params);

// The options of a method that reads and then writes, for its read: a condition
// in `params` is the write's, and DynamoDB refuses a read that carries one.
const forRead = options => {
  if (!options?.params?.ConditionExpression) return options;
  const {ConditionExpression, ...params} = options.params;
  return {...options, params};
};

// AWS SDK CCF ("ConditionalCheckFailedException") is the signal for
// ifNotExists / ifExists. Detected by .name because the DocumentClient
// exposes the error class identity differently across versions /
// bundlers, but `.name` is stable.
const isConditionFailure = err => err && (err.name === 'ConditionalCheckFailedException' || err.__type === 'ConditionalCheckFailedException');

// A value the caller got wrong. `mapErrorStatus` maps the name to the policy's
// validation status, and the code goes to the client.
const validationError = (code, message) => Object.assign(new Error(message), {name: 'ValidationError', code});

// Map an SDK error to a `MassOpFailureReason` enum value. Unmapped
// errors fall through to `'Unknown'`; the original error is preserved
// on `sdkError`.
const classifyMassOpError = err => {
  const name = err?.name;
  if (name === 'ConditionalCheckFailedException') return 'ConditionalCheckFailed';
  if (name === 'ValidationException') return 'ValidationException';
  if (name === 'ProvisionedThroughputExceededException') return 'ProvisionedThroughputExceeded';
  return 'Unknown';
};

// Deep-equality for DynamoDB attribute values: scalars, arrays, plain
// objects, Sets. Used by `edit()` to suppress SET clauses for unchanged
// fields. Not a general-purpose equality — e.g., Binary (Uint8Array) in
// Sets won't compare structurally, but no-op SETs on binaries only
// cost a wasted WCU, not correctness.
const deepEqual = (a, b) => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof Set) return b instanceof Set && a.size === b.size && [...a].every(v => b.has(v));
  if (b instanceof Set) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (Array.isArray(b)) return false;
  const ak = Object.keys(a),
    bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
};

// Closed op vocabulary for the `<op>-<field>=<value>` filter grammar.
// Kept in sync with the rest-core `parseFilter` parser's op set.
const ALL_FILTER_OPS = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'in', 'btw', 'beg', 'ct', 'ex', 'nx']);
const FILTER_OP_COMPARISON = {eq: '=', ne: '<>', lt: '<', le: '<=', gt: '>', ge: '>='};
const FILTER_OP_NO_VALUE = new Set(['ex', 'nx']);
const PARTITION_KEY_OPS = new Set(['eq']);
const SORT_KEY_OPS = new Set(['eq', 'beg', 'btw', 'lt', 'le', 'gt', 'ge']);

// The attributes that a key condition names, its `#` aliases resolved.
const attributesIn = (expression, names) =>
  new Set((expression?.match(/[:#]?\w+/g) || []).filter(token => token[0] !== ':').map(token => names?.[token] ?? token));

// DynamoDB takes one condition on a sort key, so an inclusive range is one clause.
const mergeRange = clauses => {
  if (clauses.length !== 2) return clauses;
  const from = clauses.find(({op}) => op === 'ge');
  const to = clauses.find(({op}) => op === 'le');
  return from && to ? [{field: from.field, op: 'btw', value: [from.value, to.value]}] : clauses;
};

// Normalize an index-key entry (GSI/LSI pk or sk) — accepts a bare string or
// a `{name, type?}` descriptor. Width is not applicable to index keys (no
// joining on them — DynamoDB sorts natively by declared type).
const normalizeIndexKey = (entry, ctx) => {
  if (typeof entry === 'string') return {name: entry, type: 'string'};
  if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') {
    throw new Error(`${ctx} must be a string or {name, type?}`);
  }
  const type = entry.type || 'string';
  if (type !== 'string' && type !== 'number' && type !== 'binary') {
    throw new Error(`${ctx}.type must be 'string' | 'number' | 'binary'`);
  }
  return {name: entry.name, type};
};

// Normalize one entry from the `indices` declaration map. Validates shape +
// fills defaults (`projection: 'all'`, `sparse: false`, `indirect: false`).
const normalizeIndex = (name, def) => {
  if (!def || typeof def !== 'object') {
    throw new Error(`options.indices['${name}'] must be an object`);
  }
  const type = def.type;
  if (type !== 'gsi' && type !== 'lsi') {
    throw new Error(`options.indices['${name}'].type must be 'gsi' | 'lsi'`);
  }
  const out = {type};
  if (type === 'gsi') {
    if (def.pk === undefined) {
      throw new Error(`options.indices['${name}'] (gsi) requires pk`);
    }
    out.pk = normalizeIndexKey(def.pk, `options.indices['${name}'].pk`);
    if (def.sk !== undefined) {
      out.sk = normalizeIndexKey(def.sk, `options.indices['${name}'].sk`);
    }
  } else {
    // lsi — inherits base table's partition key; only alternate sort is declared.
    if (def.pk !== undefined) {
      throw new Error(`options.indices['${name}'] (lsi) does not accept pk — LSIs inherit the base table's partition key`);
    }
    if (def.sk === undefined) {
      throw new Error(`options.indices['${name}'] (lsi) requires sk`);
    }
    out.sk = normalizeIndexKey(def.sk, `options.indices['${name}'].sk`);
  }
  const projection = def.projection === undefined ? 'all' : def.projection;
  if (
    projection !== 'all' &&
    projection !== 'keys-only' &&
    !(Array.isArray(projection) && projection.length > 0 && projection.every(f => typeof f === 'string'))
  ) {
    throw new Error(`options.indices['${name}'].projection must be 'all' | 'keys-only' | non-empty string[]`);
  }
  out.projection = Array.isArray(projection) ? projection.slice() : projection;
  // Truthy means sparse, so a declaration of the retracted `{onlyWhen}` form
  // still constructs and behaves as `sparse: true`.
  out.sparse = Boolean(def.sparse);
  out.indirect = def.indirect === true;
  return out;
};

// Normalize a keyFields entry — accepts a bare string or a full descriptor.
// Bare string `'state'` → `{name: 'state', type: 'string'}`.
const normalizeKeyFieldSpec = (entry, index, composite) => {
  if (typeof entry === 'string') return {name: entry, type: 'string'};
  if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') {
    throw new Error(`options.keyFields[${index}] must be a string or {name, type?, width?}`);
  }
  const type = entry.type || 'string';
  if (type !== 'string' && type !== 'number' && type !== 'binary') {
    throw new Error(`options.keyFields[${index}].type must be 'string' | 'number' | 'binary'`);
  }
  const field = {name: entry.name, type};
  if (entry.width !== undefined) {
    if (!Number.isInteger(entry.width) || entry.width < 1) {
      throw new Error(`options.keyFields[${index}].width must be a positive integer`);
    }
    field.width = entry.width;
  }
  // width is required for {type: 'number'} in composite keys — zero-padding
  // preserves lexicographic sort on the joined string key.
  if (composite && type === 'number' && field.width === undefined) {
    throw new Error(`options.keyFields[${index}] ({name: '${field.name}', type: 'number'}) requires 'width' in a composite keyFields`);
  }
  return field;
};

export class Adapter {
  constructor(options) {
    if (!options) throw new Error('AdapterOptions are required');
    if (!options.client) throw new Error('options.client (DynamoDBDocumentClient) is required');
    if (!options.table) throw new Error('options.table is required');
    if (!Array.isArray(options.keyFields) || !options.keyFields.length) {
      throw new Error('options.keyFields must be a non-empty array');
    }

    // Normalize typed keyFields descriptors — canonical typed array, each
    // entry `{field, type, width?}`. Bare-string inputs are normalized into
    // this shape. Callers reading just the name use `keyFields[i].name`.
    const composite = options.keyFields.length > 1;
    this.keyFields = options.keyFields.map((e, i) => normalizeKeyFieldSpec(e, i, composite));

    // Optional structuralKey declaration. Required when keyFields is composite
    // (more than one component) — the join shape is the only way to form a
    // sort key out of multiple component fields. Accepts string shorthand
    // `'-sk'` or full descriptor `{name, separator?}` (separator defaults
    // to `'|'`).
    if (options.structuralKey !== undefined) {
      let name, sep;
      if (typeof options.structuralKey === 'string') {
        if (options.structuralKey.length === 0) {
          throw new Error('options.structuralKey (string shorthand) must be non-empty');
        }
        name = options.structuralKey;
        sep = undefined;
      } else if (options.structuralKey && typeof options.structuralKey === 'object' && typeof options.structuralKey.name === 'string') {
        name = options.structuralKey.name;
        sep = options.structuralKey.separator;
        if (sep !== undefined && typeof sep !== 'string') {
          throw new Error('options.structuralKey.separator must be a string');
        }
      } else {
        throw new Error('options.structuralKey must be a string (shorthand for name) or {name: string, separator?: string}');
      }
      this.structuralKey = {name, separator: sep === undefined ? '|' : sep};
    } else if (composite) {
      throw new Error('options.structuralKey is required when options.keyFields is composite (length > 1)');
    }

    // Optional typeLabels — paired 1:1 with keyFields. Lets `adapter.typeOf`
    // return a named label instead of a raw depth number.
    if (options.typeLabels !== undefined) {
      if (!Array.isArray(options.typeLabels) || options.typeLabels.some(l => typeof l !== 'string')) {
        throw new Error('options.typeLabels must be an array of strings');
      }
      if (options.typeLabels.length !== this.keyFields.length) {
        throw new Error(`options.typeLabels length (${options.typeLabels.length}) must match keyFields length (${this.keyFields.length})`);
      }
      this.typeLabels = options.typeLabels.slice();
    }

    // Optional typeDiscriminator — overrides depth-based detection when the
    // named field is present on the item. Accepts string shorthand
    // `'kind'` or full descriptor `{name}`.
    if (options.typeDiscriminator !== undefined) {
      let discName;
      if (typeof options.typeDiscriminator === 'string') {
        if (options.typeDiscriminator.length === 0) {
          throw new Error('options.typeDiscriminator (string shorthand) must be non-empty');
        }
        discName = options.typeDiscriminator;
      } else if (options.typeDiscriminator && typeof options.typeDiscriminator === 'object' && typeof options.typeDiscriminator.name === 'string') {
        discName = options.typeDiscriminator.name;
      } else {
        throw new Error('options.typeDiscriminator must be a string (shorthand for name) or {name: string}');
      }
      this.typeDiscriminator = {name: discName};
    }

    // Optional typeField — when set, the built-in prepare step writes
    // `typeOf(item)` to this field on every full-write insert (patches
    // skip, and items that already carry the field are left alone).
    // Enables the Pattern 1 sparse-GSI recipe (`pk=kind`) without
    // requiring the user to write a prepare hook for the common case.
    if (options.typeField !== undefined) {
      if (typeof options.typeField !== 'string' || options.typeField.length === 0) {
        throw new Error('options.typeField must be a non-empty string');
      }
      this.typeField = options.typeField;
    }

    // Optional technicalPrefix — when declared, marks fields that are
    // adapter-managed (structural key, search mirrors, sparse markers,
    // future versionField / createdAtField). Incoming user items are
    // rejected if they carry any field starting with this prefix; on read,
    // all such fields are stripped from items before the user's revive hook
    // sees them. Every adapter-managed field name must itself start with
    // this prefix (validated below).
    if (options.technicalPrefix !== undefined) {
      if (typeof options.technicalPrefix !== 'string' || options.technicalPrefix.length === 0) {
        throw new Error('options.technicalPrefix must be a non-empty string');
      }
      this.technicalPrefix = options.technicalPrefix;
    }

    // Optional versionField — optimistic-concurrency attribute.
    // Writes auto-condition on the stored version matching the item's
    // incoming version, and auto-increment on success. Must start with
    // technicalPrefix (validated below). Preserved across revive so
    // callers can round-trip the version through read-modify-write.
    if (options.versionField !== undefined) {
      if (typeof options.versionField !== 'string' || options.versionField.length === 0) {
        throw new Error('options.versionField must be a non-empty string');
      }
      this.versionField = options.versionField;
    }

    // Optional createdAtField — stores the item's creation timestamp.
    // Used by the `asOf` mass-op option to scope to items that existed
    // at a point in time (`<createdAtField> <= :asOf`). Toolkit does
    // NOT auto-write this field — the user's `prepare` hook is
    // responsible. Whatever format they write (epoch ms, ISO string,
    // epoch seconds) dictates what `asOf` must pass through. Date
    // instances are auto-converted to ISO 8601 as a convenience.
    if (options.createdAtField !== undefined) {
      if (typeof options.createdAtField !== 'string' || options.createdAtField.length === 0) {
        throw new Error('options.createdAtField must be a non-empty string');
      }
      this.createdAtField = options.createdAtField;
    }

    // Opt-in reserved-record descriptor key (T2, 3.6.0). When declared,
    // `ensureTable` and the first `verifyTable` write a JSON snapshot of
    // this adapter's declaration at `{keyFields[0]: descriptorKey}` so
    // subsequent `verifyTable` calls can detect drift beyond what
    // `DescribeTable` reports (marshalling helpers, search mirrors,
    // filterable allowlist, etc.). Default unset — IaC-managed tables
    // ignore this entirely.
    if (options.descriptorKey !== undefined) {
      if (typeof options.descriptorKey !== 'string' || options.descriptorKey.length === 0) {
        throw new Error('options.descriptorKey must be a non-empty string');
      }
      this.descriptorKey = options.descriptorKey;
    }

    // Default retry policy for chunked batch I/O (BatchWriteItem / BatchGetItem):
    // {backoff?: () => Iterable<number>, maxAttempts?: number}. Per-call
    // options.retry overrides. Default unset — AWS-guidance backoff (50ms → 20s
    // cap, 8 attempts). Transactions are excluded: their conflicts are the
    // caller's to retry.
    if (options.retry !== undefined) this.retry = options.retry;

    this.client = options.client;
    this.table = options.table;
    this.projectionFieldMap = options.projectionFieldMap || {};
    this.searchable = options.searchable || {};
    this.searchablePrefix = options.searchablePrefix || '-search-';
    this.indirectIndices = options.indirectIndices || {};

    // `filterable` — allowlist for the `<op>-<field>=<value>` filter
    // grammar. Two shapes accepted per field:
    //   `['eq', 'beg', ...]`          — ops only; type inferred from
    //                                   keyFields / indices (fallback 'string')
    //   `{ops: [...], type?: 'string' | 'number' | 'binary'}`
    //                                 — ops + explicit type coercion for
    //                                   fields not reachable from keyFields
    //                                   / indices (e.g. plain data fields)
    // Validated at construction: every op from the closed vocabulary;
    // type (when present) one of the DynamoDB scalar types.
    this.filterable = {};
    this.filterableTypes = {};
    if (options.filterable !== undefined) {
      if (typeof options.filterable !== 'object' || options.filterable === null) {
        throw new Error('options.filterable must be a plain object');
      }
      for (const field of Object.keys(options.filterable)) {
        const entry = options.filterable[field];
        let ops;
        let type;
        if (Array.isArray(entry)) {
          ops = entry;
        } else if (entry && typeof entry === 'object' && Array.isArray(entry.ops)) {
          ops = entry.ops;
          type = entry.type;
        } else {
          throw new Error(`options.filterable['${field}'] must be an array of ops or {ops: [...], type?}`);
        }
        if (ops.length === 0) {
          throw new Error(`options.filterable['${field}'] must be a non-empty array of ops`);
        }
        for (const op of ops) {
          if (typeof op !== 'string' || !ALL_FILTER_OPS.has(op)) {
            throw new Error(`options.filterable['${field}'] contains invalid op '${op}'. Allowed: ${[...ALL_FILTER_OPS].join(', ')}`);
          }
        }
        if (type !== undefined && type !== 'string' && type !== 'number' && type !== 'binary') {
          throw new Error(`options.filterable['${field}'].type must be 'string' | 'number' | 'binary'`);
        }
        this.filterable[field] = ops.slice();
        if (type) this.filterableTypes[field] = type;
      }
    }

    // Normalize the `indices` map. Legacy `indirectIndices: {name: 1}` entries
    // are synthesised into minimal `{type: 'gsi', indirect: true,
    // projection: 'keys-only'}` shapes — enough for the second-hop BatchGet
    // routing, without the pk/sk info that the new declaration carries
    // (legacy entries can't participate in sort inference or filter-grammar
    // type coercion; users who need those features migrate to `indices`).
    this.indices = {};
    if (options.indices !== undefined) {
      if (typeof options.indices !== 'object' || options.indices === null) {
        throw new Error('options.indices must be a plain object');
      }
      for (const name of Object.keys(options.indices)) {
        this.indices[name] = normalizeIndex(name, options.indices[name]);
      }
    }
    for (const name of Object.keys(this.indirectIndices)) {
      if (!this.indirectIndices[name]) continue;
      if (this.indices[name]) {
        // Already declared via `indices` — just ensure indirect=true.
        this.indices[name].indirect = true;
      } else {
        this.indices[name] = {type: 'gsi', indirect: true, projection: 'keys-only', sparse: false};
      }
    }

    // A6': parent-child relationship declaration for cascade primitives.
    // `{structural: true}` opts into treating the composite structural key
    // as a parent-child hierarchy. Without a declaration, cascade
    // primitives (`deleteAllUnder` / `cloneAllUnder` / `moveAllUnder`)
    // throw `CascadeNotDeclared`. The toolkit does not infer cascade
    // scope from composite `keyFields` alone — a composite key is a join
    // pattern, which is not the same as a parent-child declaration.
    this.relationships = null;
    if (options.relationships !== undefined) {
      if (typeof options.relationships !== 'object' || options.relationships === null) {
        throw new Error('options.relationships must be a plain object');
      }
      if (options.relationships.structural !== undefined && typeof options.relationships.structural !== 'boolean') {
        throw new Error('options.relationships.structural must be a boolean');
      }
      if (options.relationships.structural === true) {
        if (this.keyFields.length < 2 || !this.structuralKey) {
          throw new Error('options.relationships.structural requires composite keyFields (length > 1) with a declared structuralKey');
        }
      }
      this.relationships = {structural: Boolean(options.relationships.structural)};
    }

    // Validate that all adapter-managed field names start with technicalPrefix
    // (when declared). This guarantees revive-time stripping catches them
    // and prepare-time incoming-field validation rejects user collisions.
    if (this.technicalPrefix) {
      const prefix = this.technicalPrefix;
      if (this.structuralKey && !this.structuralKey.name.startsWith(prefix)) {
        throw new Error(`options.structuralKey.name '${this.structuralKey.name}' must start with options.technicalPrefix '${prefix}'`);
      }
      if (Object.keys(this.searchable).length && !this.searchablePrefix.startsWith(prefix)) {
        throw new Error(`options.searchablePrefix '${this.searchablePrefix}' must start with options.technicalPrefix '${prefix}'`);
      }
      if (this.versionField && !this.versionField.startsWith(prefix)) {
        throw new Error(`options.versionField '${this.versionField}' must start with options.technicalPrefix '${prefix}'`);
      }
      if (this.createdAtField && !this.createdAtField.startsWith(prefix)) {
        throw new Error(`options.createdAtField '${this.createdAtField}' must start with options.technicalPrefix '${prefix}'`);
      }
    } else {
      if (this.versionField) {
        throw new Error('options.versionField requires options.technicalPrefix to be declared');
      }
      if (this.createdAtField) {
        throw new Error('options.createdAtField requires options.technicalPrefix to be declared');
      }
    }

    // Compute the DB primary-key attribute names. With `structuralKey`
    // declared, the base table's sort key IS the structural-key field
    // (partition key = keyFields[0]). Without it, the partition key is the
    // only primary-key attribute — the whole keyFields is that one name.
    // Used by `_restrictKey` when extracting DB keys from items, and by
    // mass-op projections that need the primary-key attributes for deletes
    // and moves.
    this.primaryKeyAttrs = this.structuralKey ? [this.keyFields[0].name, this.structuralKey.name] : this.keyFields.map(f => f.name);

    // Key attributes of `sparse: true` indices, dropped by the built-in
    // prepare when undefined or null: DynamoDB rejects a NULL index key.
    this.sparseKeyAttrs = [
      ...new Set(
        Object.values(this.indices)
          .filter(idx => idx.sparse)
          .flatMap(idx => [idx.pk, idx.sk])
          .filter(key => key)
          .map(key => key.name)
      )
    ];

    // Hook composition: wrap the user's prepare / revive / prepareKey hooks
    // with built-in steps that run before the user hook. The inner built-in
    // step checks its own conditions — if `technicalPrefix`, `structuralKey`,
    // and `searchable` are all unset, the built-in steps are pure identity
    // and behaviour matches v3.1.2. Wrapping unconditionally avoids a
    // branching-on-features code path; the per-call overhead is one function
    // call per hook invocation.
    const userHooks = {...defaultHooks, ...(options.hooks || {})};
    const userPrepare = userHooks.prepare;
    const userRevive = userHooks.revive;
    const userPrepareKey = userHooks.prepareKey;
    // Invoke user hooks with `this` bound to the Adapter, so they can read
    // `this.searchable` / `this.keyFields` / `this.structuralKey` etc.
    // directly. Matches the intent of v3.1.2 user code that referenced
    // `this.searchable` (which happened to work by accident — v3.1.2 bound
    // `this` to `this.hooks` and the user's short-circuit `?.` swallowed the
    // undefined; now it's genuinely the Adapter instance).
    userHooks.prepare = (item, isPatch) => userPrepare.call(this, this._builtInPrepare(item, isPatch), isPatch);
    userHooks.revive = (rawItem, fields) => userRevive.call(this, this._builtInRevive(rawItem), fields);
    userHooks.prepareKey = (key, index) => userPrepareKey.call(this, this._builtInPrepareKey(key, index), index);
    this.hooks = userHooks;
  }

  // --- built-in prepare / revive steps (gated by technicalPrefix) ---

  _builtInPrepare(item, isPatch) {
    if (!item || typeof item !== 'object') return item;
    // Fast path: nothing declared, nothing to do — byte-for-byte identical
    // behaviour to v3.1.2.
    const hasSearchable = Object.keys(this.searchable).length > 0;
    const hasSparse = this.sparseKeyAttrs.length > 0;
    if (!this.technicalPrefix && !this.structuralKey && !hasSearchable && !this.typeField && !hasSparse) return item;

    // 1. Reject incoming user fields that start with technicalPrefix.
    //    Exceptions: `versionField` and `createdAtField` are allowed —
    //    callers round-trip them through reads (for OC and for
    //    scope-freeze caller awareness).
    if (this.technicalPrefix) {
      const versionField = this.versionField;
      const createdAtField = this.createdAtField;
      for (const key of Object.keys(item)) {
        if (key.startsWith(this.technicalPrefix) && key !== versionField && key !== createdAtField) {
          throw validationError(
            'ReservedField',
            `prepare: incoming field '${key}' starts with technicalPrefix '${this.technicalPrefix}' — this is an adapter-managed namespace and must not appear in caller items`
          );
        }
      }
    }

    const out = {...item};

    // 2. Structural key — full writes only. Patches can't change primary-key
    //    attributes via UpdateExpression, so skip. Single-field keyFields
    //    don't have a structural key (the key field itself is the sort key).
    if (!isPatch && this.structuralKey) {
      const components = [];
      for (const field of this.keyFields) {
        const v = item[field.name];
        if (v === undefined || v === null) break;
        components.push(this._formatKeyComponent(field, v));
      }
      if (components.length > 0) {
        out[this.structuralKey.name] = components.join(this.structuralKey.separator);
      }
    }

    // 3. Searchable mirrors — write for any searchable field present in
    //    item (works for full writes and patches alike).
    for (const searchField of Object.keys(this.searchable)) {
      const v = item[searchField];
      if (v !== undefined && v !== null) {
        out[this.searchablePrefix + searchField] = String(v).toLowerCase();
      }
    }

    // 4. typeField auto-write — full writes only; user-written value wins.
    //    Stamps `typeOf(item)` so Pattern-1 sparse GSIs (pk = typeField)
    //    can classify every record without the user maintaining the field
    //    manually. Patches skip (the value persists from the original put).
    if (!isPatch && this.typeField && (out[this.typeField] === undefined || out[this.typeField] === null)) {
      // Compute typeOf against `out` (has structuralKey set) — irrelevant
      // to typeOf, which only inspects keyFields + discriminator, but
      // keeps the input stable in case future typeOf logic depends on it.
      const label = this.typeOf(out);
      if (label !== undefined) out[this.typeField] = label;
    }

    // 5. Sparse-index keys — full writes only; an undefined or null key
    //    attribute is dropped so the item stays out of the index instead of
    //    failing the write. Runs after step 4 so an index keyed on typeField
    //    sees the stamped label.
    if (!isPatch) {
      for (const attr of this.sparseKeyAttrs) {
        if (out[attr] === undefined || out[attr] === null) delete out[attr];
      }
    }

    return out;
  }

  _builtInRevive(rawItem) {
    if (!this.technicalPrefix || !rawItem || typeof rawItem !== 'object') return rawItem;
    const prefix = this.technicalPrefix;
    const versionField = this.versionField;
    const createdAtField = this.createdAtField;
    const out = {};
    for (const key of Object.keys(rawItem)) {
      if (!key.startsWith(prefix) || key === versionField || key === createdAtField) out[key] = rawItem[key];
    }
    return out;
  }

  _builtInPrepareKey(key, index) {
    if (!key || typeof key !== 'object') return key;
    if (index) return key;
    if (!this.structuralKey) return key;
    const components = [];
    for (const field of this.keyFields) {
      const v = key[field.name];
      if (v === undefined || v === null) break;
      components.push(this._formatKeyComponent(field, v));
    }
    if (components.length === 0) return key;
    return {
      ...key,
      [this.structuralKey.name]: components.join(this.structuralKey.separator)
    };
  }

  // --- type detection ---

  typeOf(item) {
    if (!item) return undefined;

    if (this.typeDiscriminator) {
      const v = item[this.typeDiscriminator.name];
      if (v !== undefined && v !== null) return '' + v;
    }

    // Count contiguous-from-start defined keyFields on the item.
    let depth = 0;
    for (const field of this.keyFields) {
      const v = item[field.name];
      if (v === undefined || v === null) break;
      ++depth;
    }

    if (depth === 0) return undefined;
    if (this.typeLabels) return this.typeLabels[depth - 1];
    return depth;
  }

  // --- canned mapFn builders (Q23 follow-up) ---

  swapPrefix(srcPrefix, dstPrefix) {
    if (!srcPrefix || typeof srcPrefix !== 'object' || !dstPrefix || typeof dstPrefix !== 'object') {
      throw new Error('swapPrefix: both srcPrefix and dstPrefix must be objects');
    }
    const srcKeys = Object.keys(srcPrefix);
    const dstKeys = Object.keys(dstPrefix);
    if (srcKeys.length === 0) {
      throw new Error('swapPrefix: srcPrefix must name at least one keyField');
    }
    if (srcKeys.length !== dstKeys.length) {
      throw new Error('swapPrefix: srcPrefix and dstPrefix must name the same keyFields');
    }
    // Validate contiguous-from-start against keyFields, and same set of keys.
    for (let i = 0; i < srcKeys.length; ++i) {
      const name = this.keyFields[i].name;
      if (srcKeys[i] !== name || dstKeys[i] !== name) {
        throw new Error(
          `swapPrefix: both prefixes must be contiguous-from-start — expected '${name}' at position ${i}, got src='${srcKeys[i]}', dst='${dstKeys[i]}'`
        );
      }
    }
    // Snapshot arrays so runtime apply doesn't re-read Object.keys order.
    const fields = srcKeys.slice();
    const src = {};
    const dst = {};
    for (const f of fields) {
      src[f] = srcPrefix[f];
      dst[f] = dstPrefix[f];
    }
    return item => {
      if (!item) return item;
      for (const f of fields) {
        if (item[f] !== src[f]) {
          throw new Error(`swapPrefix: item does not match srcPrefix — expected '${f}' === ${JSON.stringify(src[f])}, got ${JSON.stringify(item[f])}`);
        }
      }
      return {...item, ...dst};
    };
  }

  overlayFields(obj) {
    if (!obj || typeof obj !== 'object') {
      throw new Error('overlayFields: overlay must be an object');
    }
    for (const field of this.keyFields) {
      const name = field.name;
      if (name in obj && (obj[name] === undefined || obj[name] === null)) {
        throw new Error(`overlayFields: cannot set keyField '${name}' to ${obj[name]} — would break destination key`);
      }
    }
    // Snapshot the overlay so later mutations of the caller's object don't affect behaviour.
    const overlay = {...obj};
    return item => (item ? {...item, ...overlay} : item);
  }

  // --- key builders (A1' / Q12) ---

  _formatKeyComponent(field, value) {
    if (field.type === 'number') {
      if (field.width !== undefined) {
        return String(value).padStart(field.width, '0');
      }
      return String(value);
    }
    return String(value);
  }

  buildKey(values, options = {}, params = {}) {
    if (!values || typeof values !== 'object') {
      throw new Error('buildKey(values): values must be an object keyed by keyFields names');
    }
    if (options.indexName !== undefined) {
      throw new Error('buildKey({indexName}) is not yet supported — use buildKeyCondition primitive for GSI targets');
    }

    const {self, partial} = options;

    // Walk keyFields, collect contiguous-from-start defined values.
    const components = [];
    let gapSeen = false;
    for (const field of this.keyFields) {
      const v = values[field.name];
      if (v === undefined || v === null) {
        gapSeen = true;
        continue;
      }
      if (gapSeen) {
        throw new Error(`buildKey: values are non-contiguous — '${field.name}' present but a preceding keyField is missing`);
      }
      components.push(this._formatKeyComponent(field, v));
    }
    if (components.length === 0) {
      throw new Error('buildKey: at least the partition keyField must be present in values');
    }

    // Single-field keyFields: equality on the lone key. No descendants to
    // match; `self` / `partial` aren't meaningful without a structural key.
    if (this.keyFields.length === 1 || !this.structuralKey) {
      if (self || partial !== undefined) {
        throw new Error('buildKey: {self} / {partial} require a structuralKey declaration (composite keyFields)');
      }
      return buildKeyCondition({name: this.keyFields[0].name, value: components[0], kind: 'exact'}, params);
    }

    // Composite keyFields → structuralKey.
    //
    // DynamoDB's Query requires BOTH the partition-key equality AND the
    // optional sort-key condition in the same KeyConditionExpression —
    // otherwise it rejects with "Query condition missed key schema
    // element". The primitive's `pkName` / `pkValue` knobs let us emit
    // both clauses in one call.
    const sep = this.structuralKey.separator;
    const base = components.join(sep);
    const pkName = this.keyFields[0].name;
    const pkValue = components[0];

    if (partial !== undefined) {
      if (typeof partial !== 'string' || partial.length === 0) {
        throw new Error('buildKey: options.partial must be a non-empty string');
      }
      // Partial prefix match at the next tier: `base | partial`.
      return buildKeyCondition({name: this.structuralKey.name, value: base + sep + partial, kind: 'prefix', pkName, pkValue}, params);
    }

    if (self) {
      // Self + descendants via a single begins_with at `base` (no trailing
      // separator). Matches the row at `_sk = base` AND every `_sk`
      // starting with `base|`. Correct iff sibling values at the last
      // supplied tier are not prefixes of each other.
      return buildKeyCondition({name: this.structuralKey.name, value: base, kind: 'prefix', pkName, pkValue}, params);
    }

    // Default: every descendant, not only the next tier; the trailing separator excludes self.
    return buildKeyCondition({name: this.structuralKey.name, value: base + sep, kind: 'prefix', pkName, pkValue}, params);
  }

  // --- internal helpers ---

  _cloneParams(params) {
    const p = cloneParams(params || {});
    p.TableName = this.table;
    return p;
  }

  _restrictKey(rawKey) {
    return restrictKey(rawKey, this.primaryKeyAttrs);
  }

  _toKey(key, index) {
    if (key instanceof Raw) return this._restrictKey(key.item);
    return this._restrictKey(this.hooks.prepareKey(key, index));
  }

  _prepareItem(item, isPatch) {
    if (item instanceof Raw) return item.item;
    return this.hooks.prepare(item, isPatch);
  }

  async _validate(item, isPatch) {
    if (item instanceof Raw) return;
    await this.hooks.validateItem(item, isPatch);
  }

  _reviveOne(rawItem, fields, options) {
    if (!rawItem) return undefined;
    if (options?.reviveItems === false) return new Raw(rawItem);
    return this.hooks.revive(rawItem, fields);
  }

  // Inject / bump the versionField on an outgoing item. First writes
  // (observed === undefined) get version 1; subsequent writes get
  // observed + 1. Returns the observed value so callers can use it in
  // the ConditionExpression. No-op when `versionField` is unset.
  _applyVersionToItem(item) {
    if (!this.versionField || !item || typeof item !== 'object') return {item, observed: undefined};
    const current = item[this.versionField];
    const observed = current === undefined || current === null ? undefined : Number(current);
    if (observed !== undefined && !Number.isFinite(observed)) {
      throw validationError('BadVersion', `'${this.versionField}' is not a number: '${current}'`);
    }
    const next = observed === undefined ? 1 : observed + 1;
    return {item: {...item, [this.versionField]: next}, observed};
  }

  // Merge the optimistic-concurrency condition of a `put`,
  // `attribute_not_exists(<pk>) OR <versionField> = :v`, into params. A `put`
  // writes a whole item, so it can create one; an update takes `_requireVersion`.
  // When `observed` is undefined (first write), we still emit the
  // `attribute_not_exists` guard so a racing insert by another writer
  // surfaces as a CCF. When `observed` is a number, the `OR` branch
  // lets the write succeed on a still-present item with the matching
  // version. Caller-supplied conditions AND-compose on top.
  _addVersionCondition(params, observed) {
    if (!this.versionField) return params;
    const names = params.ExpressionAttributeNames || {};
    const values = params.ExpressionAttributeValues || {};
    const pkAlias = '#vfpk' + Object.keys(names).length;
    names[pkAlias] = this.keyFields[0].name;

    let condition;
    if (observed === undefined) {
      condition = `attribute_not_exists(${pkAlias})`;
    } else {
      const vfAlias = '#vf' + Object.keys(names).length;
      names[vfAlias] = this.versionField;
      const vAlias = ':vfv' + Object.keys(values).length;
      values[vAlias] = observed;
      params.ExpressionAttributeValues = values;
      condition = `attribute_not_exists(${pkAlias}) OR ${vfAlias} = ${vAlias}`;
    }
    params.ExpressionAttributeNames = names;

    params.ConditionExpression = params.ConditionExpression ? `(${condition}) AND (${params.ConditionExpression})` : condition;
    return params;
  }

  // Merge a condition that the item exists at `version`, or exists with no
  // version when that is undefined. `UpdateItem` creates an absent item, so no
  // branch may let one pass.
  _requireVersion(params, version) {
    if (version === undefined) params = this._checkExistence(params);
    const names = params.ExpressionAttributeNames || {};
    const alias = '#vf' + Object.keys(names).length;
    names[alias] = this.versionField;
    params.ExpressionAttributeNames = names;

    let condition = `attribute_not_exists(${alias})`;
    if (version !== undefined) {
      const values = params.ExpressionAttributeValues || {};
      const valueAlias = ':vfv' + Object.keys(values).length;
      values[valueAlias] = Number(version);
      params.ExpressionAttributeValues = values;
      condition = `${alias} = ${valueAlias}`;
    }
    params.ConditionExpression = params.ConditionExpression ? `(${condition}) AND (${params.ConditionExpression})` : condition;
    return params;
  }

  // AND-merge `<pk> <> :descriptorKey` into FilterExpression so the
  // reserved descriptor record (at pk = descriptorKey) never leaks into
  // list-op results. No-op when the adapter has no `descriptorKey` set
  // or the caller passes `{includeDescriptor: true}` (escape hatch for
  // toolkit introspection tools).
  //
  // Only applied on Scans. Queries already constrain the base-table pk
  // via KeyConditionExpression (descriptor's pk = descriptorKey can't
  // match a Query on state = 'TX'); a sparse GSI Query wouldn't have
  // the descriptor's attributes at all. Also DynamoDB rejects
  // FilterExpressions that reference primary-key attributes when a
  // KeyConditionExpression uses them, so skipping on Queries is also
  // required for correctness.
  _hideDescriptor(params, options) {
    if (!this.descriptorKey) return params;
    if (options?.includeDescriptor) return params;
    if (params.KeyConditionExpression) return params;
    const pkName = this.keyFields[0].name;
    const names = params.ExpressionAttributeNames || {};
    const values = params.ExpressionAttributeValues || {};
    const nameAlias = '#dn' + Object.keys(names).length;
    const valueAlias = ':dv' + Object.keys(values).length;
    names[nameAlias] = pkName;
    values[valueAlias] = this.descriptorKey;
    params.ExpressionAttributeNames = names;
    params.ExpressionAttributeValues = values;
    const clause = `${nameAlias} <> ${valueAlias}`;
    params.FilterExpression = params.FilterExpression ? `(${clause}) AND (${params.FilterExpression})` : clause;
    return params;
  }

  // AND-merge `<createdAtField> <= :asOf` into FilterExpression for a
  // mass-op scope-freeze. `asOf` accepts Date (auto-converted to ISO
  // 8601), string, or number — toolkit passes scalar through, so the
  // caller's chosen storage format drives the comparison. Throws
  // `CreatedAtFieldNotDeclared` when `asOf` is supplied without the
  // adapter opting in.
  _applyAsOf(params, asOf) {
    if (asOf === undefined || asOf === null) return params;
    if (!this.createdAtField) throw new CreatedAtFieldNotDeclared();

    const value = asOf instanceof Date ? asOf.toISOString() : asOf;
    const names = params.ExpressionAttributeNames || {};
    const values = params.ExpressionAttributeValues || {};
    const nameAlias = '#asOfn' + Object.keys(names).length;
    const valueAlias = ':asOfv' + Object.keys(values).length;
    names[nameAlias] = this.createdAtField;
    values[valueAlias] = value;
    params.ExpressionAttributeNames = names;
    params.ExpressionAttributeValues = values;

    const filter = `${nameAlias} <= ${valueAlias}`;
    params.FilterExpression = params.FilterExpression ? `(${filter}) AND (${params.FilterExpression})` : filter;
    return params;
  }

  // Append `ADD <versionField> :1` to an UpdateExpression. DynamoDB's
  // ADD action initialises a missing numeric attribute to 0 before
  // adding, so a first-time patch correctly produces version = 1.
  _addVersionIncrement(params) {
    if (!this.versionField) return params;
    const names = params.ExpressionAttributeNames || {};
    const values = params.ExpressionAttributeValues || {};
    const vfAlias = '#vfinc' + Object.keys(names).length;
    names[vfAlias] = this.versionField;
    const oneAlias = ':vfone' + Object.keys(values).length;
    values[oneAlias] = 1;
    params.ExpressionAttributeNames = names;
    params.ExpressionAttributeValues = values;
    const clause = `${vfAlias} ${oneAlias}`;
    const expr = params.UpdateExpression || '';
    // Compose with any existing ADD clause; otherwise append ADD <clause>.
    const addMatch = /(^|\s)ADD\s+([^]*?)(?=\s(SET|REMOVE|DELETE)\s|$)/i.exec(expr);
    if (addMatch) {
      const insertAt = addMatch.index + addMatch[0].length;
      params.UpdateExpression = expr.slice(0, insertAt).replace(/\s*$/, '') + ', ' + clause + expr.slice(insertAt);
    } else {
      params.UpdateExpression = expr ? expr + ' ADD ' + clause : 'ADD ' + clause;
    }
    return params;
  }

  _checkExistence(params, invert) {
    const names = params.ExpressionAttributeNames || {};
    const alias = '#k' + Object.keys(names).length;
    names[alias] = this.keyFields[0].name;
    const condition = `attribute_${invert ? 'not_' : ''}exists(${alias})`;
    params.ExpressionAttributeNames = names;
    params.ConditionExpression = params.ConditionExpression ? `${condition} AND (${params.ConditionExpression})` : condition;
    return params;
  }

  _isIndirect(params, options) {
    if (options?.ignoreIndirection) return false;
    const idx = params?.IndexName;
    return Boolean(idx && this.indices[idx]?.indirect);
  }

  _isPartialIndex(params) {
    const spec = this.indices[params?.IndexName];
    return Boolean(spec && (spec.indirect || spec.projection !== 'all'));
  }

  _projectKeys(params) {
    delete params.ProjectionExpression;
    return addProjection(params, this.primaryKeyAttrs, null, true);
  }

  // The second hop: the base-table rows behind index entries, in their order.
  // An entry whose row is gone is dropped.
  async _readBaseRows(entries, params, options) {
    const p = this._cloneParams(params);
    delete p.IndexName;
    const rows = await readByKeys(
      this.client,
      this.table,
      entries.map(entry => this._restrictKey(entry)),
      cleanParams(p),
      options?.retry ?? this.retry
    );
    return rows.filter(Boolean);
  }

  _checkConsistentRead(params) {
    if (!params?.ConsistentRead) return;
    const idx = params.IndexName;
    if (!idx) return;
    const spec = this.indices[idx];
    if (spec && spec.type === 'gsi') throw new ConsistentReadOnGSIRejected(idx);
  }

  _typeOfField(name) {
    if (this.filterableTypes[name]) return this.filterableTypes[name];
    for (const f of this.keyFields) if (f.name === name) return f.type;
    for (const spec of Object.values(this.indices)) {
      if (spec.pk && spec.pk.name === name) return spec.pk.type;
      if (spec.sk && spec.sk.name === name) return spec.sk.type;
    }
    return 'string';
  }

  coerceFilterValue(name, value) {
    const type = this._typeOfField(name);
    if (type === 'number') {
      const n = Number(value);
      if (Number.isNaN(n)) throw validationError('BadFilterValue', `filter value for '${name}' is not a valid number: '${value}'`);
      return n;
    }
    // 'string' and 'binary' both passed through as-is for now; binary
    // typically arrives already-encoded (base64 string), which DynamoDB's
    // DocumentClient accepts as a Buffer/Uint8Array — callers coerce ahead
    // of time if they need binary filter values.
    return value;
  }

  // The key attributes of the index or the table that `params` reads. An index
  // that isn't declared has none known.
  _targetKey(params) {
    const name = params?.IndexName;
    if (!name) return {pkName: this.keyFields[0].name, skName: this.structuralKey?.name};
    const index = this.indices[name];
    if (!index) return {};
    return {pkName: index.pk ? index.pk.name : this.keyFields[0].name, skName: index.sk?.name}; // LSI inherits base pk
  }

  // The clause on a key attribute as a list of one or none. More than one, an
  // op that a key condition lacks, or an attribute already taken can't be sent.
  _keyClause(clauses, ops, taken) {
    if (!clauses.length) return clauses;
    const [{field, op}] = clauses;
    if (clauses.length === 1 && ops.has(op) && !taken.has(field)) return clauses;
    throw validationError(
      'BadFilterCombination',
      `filters on the key attribute '${field}' can't be combined: a Query takes one condition on it (${[...ops].join(', ')}, or ge with le on a sort key)`
    );
  }

  applyFilter(params, clauses) {
    if (!clauses || clauses.length === 0) return params;
    // Validate allowlist first — fail fast on the whole request.
    for (const c of clauses) {
      const allowed = this.filterable[c.field];
      if (!allowed) throw new BadFilterField(c.field);
      if (!allowed.includes(c.op)) throw new BadFilterOp(c.field, c.op);
    }

    const {pkName, skName} = this._targetKey(params);

    // A Query takes one condition for each key attribute, and no filter on one.
    // A Scan filters by any attribute.
    const onPk = clauses.filter(({field}) => field === pkName);
    const onSk = clauses.filter(({field}) => field === skName);
    const isQuery = Boolean(params.KeyConditionExpression) || onPk.some(({op}) => op === 'eq');
    let keyed = [];
    let rest = clauses;
    if (isQuery) {
      const taken = attributesIn(params.KeyConditionExpression, params.ExpressionAttributeNames);
      keyed = [...this._keyClause(onPk, PARTITION_KEY_OPS, taken), ...this._keyClause(mergeRange(onSk), SORT_KEY_OPS, taken)];
      rest = clauses.filter(({field}) => field !== pkName && field !== skName);
    }

    const alloc = makeAllocator(params, '#ff', ':ffv');

    const kcParts = [];
    const feParts = [];

    for (const c of [...keyed, ...rest]) {
      const target = keyed.includes(c) ? kcParts : feParts;
      const nameAlias = alloc.name(c.field);

      if (FILTER_OP_NO_VALUE.has(c.op)) {
        target.push(c.op === 'ex' ? 'attribute_exists(' + nameAlias + ')' : 'attribute_not_exists(' + nameAlias + ')');
        continue;
      }
      if (c.op === 'in') {
        const vs = c.value;
        if (!Array.isArray(vs) || vs.length === 0) throw validationError('BadFilterValue', `filter 'in' on '${c.field}' requires at least one value`);
        const aliases = vs.map(v => alloc.value(this.coerceFilterValue(c.field, v)));
        target.push(nameAlias + ' IN (' + aliases.join(', ') + ')');
        continue;
      }
      if (c.op === 'btw') {
        const vs = c.value;
        if (!Array.isArray(vs) || vs.length !== 2) throw validationError('BadFilterValue', `filter 'btw' on '${c.field}' requires exactly 2 values`);
        const lo = alloc.value(this.coerceFilterValue(c.field, vs[0]));
        const hi = alloc.value(this.coerceFilterValue(c.field, vs[1]));
        target.push(nameAlias + ' BETWEEN ' + lo + ' AND ' + hi);
        continue;
      }
      if (c.op === 'beg') {
        const v = alloc.value(this.coerceFilterValue(c.field, c.value));
        target.push('begins_with(' + nameAlias + ', ' + v + ')');
        continue;
      }
      if (c.op === 'ct') {
        const v = alloc.value(this.coerceFilterValue(c.field, c.value));
        target.push('contains(' + nameAlias + ', ' + v + ')');
        continue;
      }
      // Comparison ops: eq ne lt le gt ge.
      const op = FILTER_OP_COMPARISON[c.op];
      const v = alloc.value(this.coerceFilterValue(c.field, c.value));
      target.push(nameAlias + ' ' + op + ' ' + v);
    }

    if (kcParts.length) {
      const expr = kcParts.join(' AND ');
      params.KeyConditionExpression = params.KeyConditionExpression ? '(' + params.KeyConditionExpression + ') AND (' + expr + ')' : expr;
    }
    if (feParts.length) {
      const expr = feParts.join(' AND ');
      params.FilterExpression = params.FilterExpression ? '(' + params.FilterExpression + ') AND (' + expr + ')' : expr;
    }
    alloc.commit();
    // Diagnostic only — non-enumerable so it never reaches the wire or survives cloneParams.
    const fallbacks = isQuery ? [] : onSk.filter(({op}) => SORT_KEY_OPS.has(op)).map(({field, op}) => ({field, op}));
    if (fallbacks.length) Object.defineProperty(params, 'filterFallbacks', {value: fallbacks, configurable: true});
    return params;
  }

  // Among the indexes that sort by the field, an LSI before a GSI, the first whose
  // partition key the filter fixes, or else the first.
  findIndexForSort(field, filter) {
    const names = Object.keys(this.indices).filter(name => this.indices[name].sk?.name === field);
    if (!names.length) throw new NoIndexForSortField(field);
    const isLsi = name => this.indices[name].type === 'lsi';
    const ordered = [...names.filter(isLsi), ...names.filter(name => !isLsi(name))];
    const fixed = new Set((filter || []).filter(({op}) => op === 'eq').map(clause => clause.field));
    return ordered.find(name => fixed.has(this._targetKey({IndexName: name}).pkName)) ?? ordered[0];
  }

  // --- batch builders (return descriptors for use with applyBatch / applyTransaction) ---

  /** @returns {Promise<{action: 'get', adapter: Adapter, params: any}>} */
  async makeGet(key, fields, params) {
    let p = this._cloneParams(params);
    p.Key = this._toKey(key, p.IndexName);
    if (fields) p = addProjection(p, fields, this.projectionFieldMap, true);
    return {action: 'get', adapter: this, params: cleanParams(p)};
  }

  /** @returns {Promise<{action: 'check', params: any}>} */
  async makeCheck(key, params) {
    const p = this._cloneParams(params);
    p.Key = this._toKey(key, p.IndexName);
    return {action: 'check', params: cleanParams(p)};
  }

  /** @returns {Promise<{action: 'put', params: any}>} */
  async makePost(item, options) {
    await this._validate(item);
    // Post is first-write. If versionField is declared, bump sets it
    // to 1 (observed is undefined, no condition on version needed —
    // attribute_not_exists already covers the race where another
    // writer got there first).
    const {item: versioned} = this._applyVersionToItem(item);
    let p = this._cloneParams(options?.params);
    p.Item = this._prepareItem(versioned);
    p = this._checkExistence(p, true);
    if (options?.returnFailedItem) p.ReturnValuesOnConditionCheckFailure = 'ALL_OLD';
    p = this.hooks.updateInput(p, {name: 'post'});
    return {action: 'put', params: cleanParams(p)};
  }

  /** @returns {Promise<{action: 'put', params: any}>} */
  async makePut(item, options) {
    const force = options?.force;
    await this._validate(item);
    let p = this._cloneParams(options?.params);
    const {item: versioned, observed} = this._applyVersionToItem(item);
    p.Item = this._prepareItem(versioned);

    if (!force) {
      if (this.versionField) {
        // OC condition replaces `attribute_exists` — the OR branch
        // handles the first-write case that plain attribute_exists
        // would refuse.
        p = this._addVersionCondition(p, observed);
      } else {
        p = this._checkExistence(p);
      }
    }

    if (options?.conditions) p = buildCondition(options.conditions, p);
    if (options?.returnFailedItem) p.ReturnValuesOnConditionCheckFailure = 'ALL_OLD';
    p = this.hooks.updateInput(p, {name: 'put', force});
    return {action: 'put', params: cleanParams(p)};
  }

  // The search mirrors of the fields that a patch deletes or sets to null.
  _orphanedMirrors(payload, options) {
    const deleted = options?.delete || [];
    return Object.keys(this.searchable)
      .filter(field => payload[field] === null || deleted.includes(field))
      .map(field => this.searchablePrefix + field);
  }

  // `delete` and `arrayOps` name fields that `prepare` never sees.
  _checkPatchPaths(options, orphans) {
    const prefix = this.technicalPrefix;
    if (!prefix) return;
    const deleted = (options?.delete || []).filter(path => !orphans.includes(path));
    const paths = [...deleted, ...(options?.arrayOps || []).map(({path}) => path)];
    const reserved = paths.find(path => path.startsWith(prefix));
    if (reserved !== undefined) throw validationError('ReservedField', `patch: '${reserved}' starts with technicalPrefix '${prefix}' and is adapter-managed`);
  }

  async _preparePatch(patch, options) {
    const removed = options?.delete;
    if (patch instanceof Raw) return {payload: {...patch.item}, removed};

    await this._validate(patch, true);
    const payload = {...this.hooks.prepare(patch, true)};
    const orphans = this._orphanedMirrors(payload, options);
    this._checkPatchPaths(options, orphans);
    if (!orphans.length) return {payload, removed};
    return {payload, removed: [...new Set([...(removed || []), ...orphans.filter(mirror => !(mirror in payload))])]};
  }

  /** @returns {Promise<{action: 'patch', params: any}>} */
  async makePatch(key, patch, options) {
    const {payload, removed} = await this._preparePatch(patch, options);
    for (const field of this.keyFields) delete payload[field.name];
    // User is not allowed to set the version field directly — it's
    // toolkit-managed. Strip silently; the ADD clause below handles
    // the real increment.
    if (this.versionField) delete payload[this.versionField];

    let p = this._cloneParams(options?.params);
    p.Key = this._toKey(key, p.IndexName);
    // Patch always requires the item to exist — applying an
    // UpdateExpression to an absent key would silently upsert, which is
    // not what `patch` means. Version condition is additive only when
    // the caller supplied `expectedVersion`; without it we condition on
    // existence but not on version (the version still ADDs +1 via
    // `_addVersionIncrement` below).
    if (this.versionField && options?.expectedVersion !== undefined) {
      p = this._requireVersion(p, options.expectedVersion);
    } else {
      p = this._checkExistence(p);
    }
    if (options?.conditions) p = buildCondition(options.conditions, p);
    p = buildUpdate(payload, {delete: removed, separator: options?.separator, arrayOps: options?.arrayOps}, p);
    // Auto-increment the version via an ADD clause on the UpdateExpression.
    // ADD is atomic on the server; also correctly initialises the attribute
    // from absent → 1 (DynamoDB treats missing numeric counters as 0 for ADD).
    if (this.versionField) {
      p = this._addVersionIncrement(p);
    }
    if (options?.returnFailedItem) p.ReturnValuesOnConditionCheckFailure = 'ALL_OLD';
    p = this.hooks.updateInput(p, {name: 'patch'});
    return {action: 'patch', params: cleanParams(p)};
  }

  /** @returns {Promise<{action: 'delete', params: any}>} */
  async makeDelete(key, options) {
    let p = this._cloneParams(options?.params);
    p.Key = this._toKey(key, p.IndexName);
    // Delete conditions on the version only when the caller supplied
    // `expectedVersion`. Plain delete (no OC) remains unconditional —
    // deletes are idempotent on absent items anyway. No increment.
    if (this.versionField && options?.expectedVersion !== undefined) p = this._requireVersion(p, options.expectedVersion);
    if (options?.conditions) p = buildCondition(options.conditions, p);
    if (options?.returnFailedItem) p.ReturnValuesOnConditionCheckFailure = 'ALL_OLD';
    p = this.hooks.updateInput(p, {name: 'delete'});
    return {action: 'delete', params: cleanParams(p)};
  }

  // --- single ops with auto-upgrade ---

  async post(item, options) {
    const batch = await this.makePost(item, options);
    const checks = await this.hooks.checkConsistency(batch);
    return dispatchWrite(this.client, batch, checks);
  }

  async put(item, options) {
    const batch = await this.makePut(item, options);
    const checks = await this.hooks.checkConsistency(batch);
    return dispatchWrite(this.client, batch, checks);
  }

  async patch(key, patch, options) {
    const batch = await this.makePatch(key, patch, options);
    const checks = await this.hooks.checkConsistency(batch);
    return dispatchWrite(this.client, batch, checks);
  }

  // Compute the edit diff from a raw DB item + mapFn. Returns a tagged
  // descriptor so callers (single-item `edit` vs mass `editListByParams`)
  // can decide what to do for each outcome: throw vs bucket, auto-move
  // vs fail. No I/O — pure transform.
  _diffForUpdate(rawItem, mapFn) {
    const revived = this.hooks.revive(rawItem);
    const mapped = mapFn(revived);
    if (!mapped) return {status: 'mapfn-dropped'};
    const prepared = this._prepareItem(mapped);

    /** @type {Record<string, unknown>} */
    const setOps = {};
    /** @type {string[]} */
    const removeOps = [];
    const allFields = new Set([...Object.keys(rawItem), ...Object.keys(prepared)]);
    for (const field of allFields) {
      const before = rawItem[field];
      const after = prepared[field];
      if (after === undefined) {
        if (before !== undefined) removeOps.push(field);
      } else if (!deepEqual(before, after)) {
        setOps[field] = after;
      }
    }

    const changedKeyFields = this.keyFields.map(f => f.name).filter(n => n in setOps || removeOps.includes(n));
    if (changedKeyFields.length) return {status: 'keyfield-changed', changedKeyFields, mapped, revived};
    if (!Object.keys(setOps).length && !removeOps.length) return {status: 'noop', revived};
    return {status: 'update', setOps, removeOps, mapped, prepared, revived};
  }

  // Build + send the UpdateCommand from a diff descriptor. Caller
  // supplies the Dynamo-shaped Key (already run through `_toKey` or
  // `_restrictKey`), so this helper doesn't re-derive it.
  async _dispatchEdit(dynamoKey, setOps, removeOps, observedVersion, options) {
    let p = this._cloneParams(options?.params);
    p.Key = dynamoKey;

    // The diff may include the versionField if the user's mapFn
    // passed the raw item through a spread. Strip it — the toolkit
    // owns the increment via the ADD clause below.
    if (this.versionField) {
      delete setOps[this.versionField];
      const idx = removeOps.indexOf(this.versionField);
      if (idx !== -1) removeOps.splice(idx, 1);
    }

    if (this.versionField) {
      p = this._requireVersion(p, observedVersion);
    } else {
      p = this._checkExistence(p);
    }
    if (options?.conditions) p = buildCondition(options.conditions, p);
    p = buildUpdate(setOps, {delete: removeOps}, p);
    if (this.versionField) {
      p = this._addVersionIncrement(p);
    }
    if (options?.returnFailedItem) p.ReturnValuesOnConditionCheckFailure = 'ALL_OLD';
    p = this.hooks.updateInput(p, {name: 'edit'});
    /** @type {{action: 'patch', params: any}} */
    const batch = {action: 'patch', params: cleanParams(p)};
    const checks = await this.hooks.checkConsistency(batch);
    await dispatchWrite(this.client, batch, checks);
  }

  async edit(key, mapFn, options) {
    // Fetch the raw DB item so we can diff against the actual stored shape
    // (technical fields included). `readFields` limits the GetItem
    // projection — callers who know only a subset of fields matter for the
    // diff can save RCU. When projected, the diff is restricted to those
    // fields plus whatever `prepare` touches (structural key, searchable
    // mirrors) — the toolkit re-adds them, so they are never missed.
    const readFields = options?.readFields;
    const addVersion = !!this.versionField && !!readFields && !readFields.includes(this.versionField);
    const rawResult = await this.getByKey(key, addVersion ? [...readFields, this.versionField] : readFields, {...forRead(options), reviveItems: false});
    if (rawResult === undefined) return undefined;
    const rawItem = rawResult instanceof Raw ? rawResult.item : rawResult;

    const diff = this._diffForUpdate(rawItem, mapFn);

    if (diff.status === 'mapfn-dropped') return undefined;
    if (diff.status === 'noop') return diff.revived;

    if (diff.status === 'keyfield-changed') {
      if (!options?.allowKeyChange) throw new KeyFieldChanged(diff.changedKeyFields);
      // `mapFn` again: `move` reads the whole row, as it is now.
      return this.move(key, mapFn, options);
    }

    // status === 'update'
    const observedVersion = this.versionField ? rawItem[this.versionField] : undefined;
    const observed = observedVersion === undefined || observedVersion === null ? undefined : Number(observedVersion);
    await this._dispatchEdit(this._toKey(key), diff.setOps, diff.removeOps, observed, options);
    // Reflect the incremented version in the returned revived item so
    // the caller can immediately use it for a follow-up write.
    if (this.versionField) {
      diff.prepared[this.versionField] = (observed || 0) + 1;
    }
    return this.hooks.revive(diff.prepared);
  }

  async editListByParams(params, mapFn, options) {
    return this._runPagedRows(params, options, async items => {
      let processed = 0;
      let skipped = 0;
      /** @type {import('../mass/index.js').MassOpFailure[]} */
      const failed = [];
      /** @type {import('../mass/index.js').MassOpConflict[]} */
      const conflicts = [];

      for (const rawItem of items) {
        const key = this._restrictKey(rawItem);
        const diff = this._diffForUpdate(rawItem, mapFn);

        if (diff.status === 'mapfn-dropped' || diff.status === 'noop') {
          ++skipped;
          continue;
        }

        if (diff.status === 'keyfield-changed') {
          if (!options?.allowKeyChange) {
            failed.push({
              key,
              reason: 'Unknown',
              details: `editListByParams: key field(s) changed [${diff.changedKeyFields.join(', ')}]; pass {allowKeyChange: true} to auto-promote to move`
            });
            continue;
          }
          try {
            // Raw: the key is the stored one, with no key fields to compose it from.
            const moved = await this.move(new Raw(key), mapFn, options);
            if (moved) ++processed;
            else ++skipped;
          } catch (err) {
            failed.push({key, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
          }
          continue;
        }

        // status === 'update'
        const observedV = this.versionField ? rawItem[this.versionField] : undefined;
        const observed = observedV === undefined || observedV === null ? undefined : Number(observedV);
        try {
          await this._dispatchEdit(key, diff.setOps, diff.removeOps, observed, options);
          ++processed;
        } catch (err) {
          // CCF in the versioned path means: either the item was
          // deleted (race) or the version changed (conflict). We can't
          // distinguish without another read — bucket into `conflicts`
          // when versionField is declared (the far more common cause),
          // otherwise `skipped` as before.
          if (isConditionFailure(err)) {
            if (this.versionField) {
              conflicts.push({key, reason: 'VersionConflict', sdkError: err});
              continue;
            }
            ++skipped;
            continue;
          }
          failed.push({key, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
        }
      }

      return {processed, skipped, failed, conflicts};
    });
  }

  // DynamoDB would refuse such a patch once per row, and with `versionField` it
  // would bump every version for nothing.
  _checkPatchChanges(patch, options) {
    const managed = [...this.primaryKeyAttrs, ...this.keyFields.map(field => field.name), this.versionField];
    const names = Object.keys(patch instanceof Raw ? patch.item : patch);
    if (options?.delete?.length || options?.arrayOps?.length || names.some(name => !managed.includes(name))) return;
    throw Object.assign(new Error('The patch changes nothing: it has no field besides the key, no path to delete, and no array operation.'), {
      status: 400,
      code: 'BadPatch'
    });
  }

  async patchListByParams(params, patch, options) {
    this._checkPatchChanges(patch, options);
    // A patch that is refused is refused for every row, so before any read.
    await this._preparePatch(patch, options);
    const patchOptions = {delete: options?.delete, separator: options?.separator, arrayOps: options?.arrayOps};

    return this._runPagedRows(params, options, async items => {
      let processed = 0;
      let skipped = 0;
      /** @type {import('../mass/index.js').MassOpFailure[]} */
      const failed = [];
      /** @type {import('../mass/index.js').MassOpConflict[]} */
      const conflicts = [];

      for (const item of items) {
        const key = this._restrictKey(item);
        const version = this.versionField ? item[this.versionField] : undefined;
        try {
          await this.patch(new Raw(key), patch, {...patchOptions, expectedVersion: version});
          ++processed;
        } catch (err) {
          if (!isConditionFailure(err)) {
            failed.push({key, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
          } else if (this.versionField) {
            conflicts.push({key, reason: 'VersionConflict', sdkError: err});
          } else {
            ++skipped;
          }
        }
      }

      return {processed, skipped, failed, conflicts};
    });
  }

  // --- subtree macros: rename / cloneWithOverwrite ---
  //
  // Scope macros for hierarchical keys. Both query the `fromExample`
  // subtree via `buildKey` (children semantics), run each item through
  // `swapPrefix(fromExample, toExample)` to derive the destination, and
  // apply an idempotent two-phase write so resumes don't corrupt state.
  // For single-record moves, use `adapter.move()`.
  //
  // rename:             put-if-not-exists (dst) → delete (src)
  //                     constructive before destructive; a refused put
  //                     whose destination equals the copy (a re-run's
  //                     own) goes on to the delete, any other destination
  //                     lands in `failed`.
  //
  // cloneWithOverwrite: delete (dst) → put (dst)
  //                     destructive before constructive; source stays.
  //                     re-runs are safe because re-deleting an absent
  //                     destination is a CCF we ignore, and the put
  //                     just rewrites on retry.
  //
  // Non-transactional. If caller needs atomicity on a single item, use
  // `move` (TransactWriteCommand).

  async rename(fromExample, toExample, options) {
    let queryParams = this.buildKey(fromExample);
    queryParams.TableName = this.table;
    queryParams = this._applyAsOf(queryParams, options?.asOf);

    const keyShifter = this.swapPrefix(fromExample, toExample);
    const mapFn = options?.mapFn ? mergeMapFn(keyShifter, options.mapFn) : keyShifter;

    return this._subtreeRename(queryParams, mapFn, options);
  }

  async cloneWithOverwrite(fromExample, toExample, options) {
    let queryParams = this.buildKey(fromExample);
    queryParams.TableName = this.table;
    queryParams = this._applyAsOf(queryParams, options?.asOf);

    const keyShifter = this.swapPrefix(fromExample, toExample);
    const mapFn = options?.mapFn ? mergeMapFn(keyShifter, options.mapFn) : keyShifter;

    return runPaged(this.client, queryParams, options, async items => {
      let processed = 0;
      let skipped = 0;
      /** @type {import('../mass/index.js').MassOpFailure[]} */
      const failed = [];

      for (const rawItem of items) {
        const srcKey = this._restrictKey(rawItem);
        const revived = this.hooks.revive(rawItem);
        const mapped = mapFn(revived);
        if (!mapped) {
          ++skipped;
          continue;
        }
        const prepared = this._prepareItem(mapped);
        const dstKey = this._restrictKey(prepared);

        // Phase 1: delete dst. Idempotent via CCF-ignore on absent
        // destination. Unconditional delete (no ifExists) — the goal
        // is "destination is empty after this phase," which an absent
        // destination already satisfies.
        try {
          await this.client.send(new DeleteCommand({TableName: this.table, Key: dstKey}));
        } catch (err) {
          if (!isConditionFailure(err)) {
            failed.push({key: srcKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
            continue;
          }
        }

        // Phase 2: put to dst unconditionally. The delete in phase 1
        // cleared any pre-existing destination; this put writes the
        // new content. Source stays intact (clone, not move).
        try {
          await this.client.send(new PutCommand({TableName: this.table, Item: prepared}));
          ++processed;
        } catch (err) {
          failed.push({key: srcKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
        }
      }

      return {processed, skipped, failed};
    });
  }

  // --- cascade primitives (A6' — 3.5.0) ---
  //
  // Subtree operations rooted at a partial `srcKey`. "Under" means self +
  // strict descendants (the key itself plus everything declared to hang
  // off it via the structural key). Require an explicit `relationships`
  // declaration — the toolkit will not infer cascade scope from composite
  // `keyFields` alone.
  //
  // Two method families per op (deliberately separate, no overload):
  //   - `...AllUnder(srcKey, dstKey, options)` — uniform prefix-swap to
  //     a single destination subtree. `options.mapFn` composes after the
  //     swap (same pattern as `rename`/`cloneWithOverwrite`).
  //   - `...AllUnderBy(srcKey, mapFn, options)` — caller-supplied mapFn
  //     drives destinations. Useful for fan-out (e.g., clone Austin
  //     records to different cities based on a property).

  _requireStructuralCascade(op) {
    if (!this.relationships?.structural) {
      throw new CascadeNotDeclared(op);
    }
  }

  _mergeMassOpResults(a, b) {
    return {
      processed: (a.processed ?? 0) + (b.processed ?? 0),
      skipped: (a.skipped ?? 0) + (b.skipped ?? 0),
      failed: [...(a.failed ?? []), ...(b.failed ?? [])],
      conflicts: [...(a.conflicts ?? []), ...(b.conflicts ?? [])]
    };
  }

  async _getRawSelf(srcKey) {
    const dbKey = this._toKey(srcKey);
    const data = await this.client.send(new GetCommand({TableName: this.table, Key: dbKey}));
    return data.Item;
  }

  // A move's copy: put unless the destination exists. A destination equal to
  // the copy (a resumed run's own) counts as written; any other is a
  // duplicate for the caller to resolve. Returns the failure, or null.
  /** @returns {Promise<import('../mass/index.js').MassOpFailure | null>} */
  async _putMoveCopy(srcKey, copy) {
    try {
      await this.client.send(new PutCommand(this._checkExistence({TableName: this.table, Item: copy}, true)));
      return null;
    } catch (err) {
      if (!isConditionFailure(err)) return {key: srcKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err};
      const data = await this.client.send(new GetCommand({TableName: this.table, Key: this._restrictKey(copy), ConsistentRead: true}));
      if (deepEqual(data.Item, copy)) return null;
      return {key: srcKey, reason: classifyMassOpError(err), details: 'the destination holds a different row', sdkError: err};
    }
  }

  // A move's source delete, conditioned on the version the move read so a
  // concurrent update isn't deleted with the row. Unconditioned without one.
  _deleteAtVersion(key, item) {
    const params = {TableName: this.table, Key: key};
    const {observed} = this._applyVersionToItem(item);
    if (observed === undefined) return params;
    params.ExpressionAttributeNames = {'#vf': this.versionField};
    params.ExpressionAttributeValues = {':vf': observed};
    params.ConditionExpression = '#vf = :vf';
    return params;
  }

  // The source changed after the move copied it: take the copy back (at its
  // own version) so a retry starts clean, and report the conflict.
  async _undoMoveCopy(srcKey, copy, err) {
    /** @type {import('../mass/index.js').MassOpConflict[]} */
    const conflicts = [{key: srcKey, reason: 'VersionConflict', sdkError: err}];
    /** @type {import('../mass/index.js').MassOpFailure[]} */
    const failed = [];
    const copyKey = this._restrictKey(copy);
    try {
      await this.client.send(new DeleteCommand(this._deleteAtVersion(copyKey, copy)));
    } catch (undoErr) {
      failed.push({key: copyKey, reason: classifyMassOpError(undoErr), details: undoErr?.message, sdkError: undoErr});
    }
    return {failed, conflicts};
  }

  async _cascadeSelfDelete(srcKey) {
    const dbKey = this._toKey(srcKey);
    // ifExists: distinguish "deleted the self node" from "self was absent"
    // in the return shape (processed vs skipped).
    const params = this._checkExistence({TableName: this.table, Key: dbKey}, false);
    try {
      await this.client.send(new DeleteCommand(params));
      return {processed: 1, skipped: 0, failed: [], conflicts: []};
    } catch (err) {
      if (isConditionFailure(err)) return {processed: 0, skipped: 1, failed: [], conflicts: []};
      return {
        processed: 0,
        skipped: 0,
        failed: [{key: dbKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err}],
        conflicts: []
      };
    }
  }

  async _cascadeSelfClone(srcKey, mapFn, options) {
    const rawItem = await this._getRawSelf(srcKey);
    if (!rawItem) return {processed: 0, skipped: 0, failed: [], conflicts: []};

    const revived = this.hooks.revive(rawItem);
    const mapped = mapFn(revived);
    if (!mapped) return {processed: 0, skipped: 1, failed: [], conflicts: []};

    const prepared = this._prepareItem(mapped);

    if (options?.ifNotExists || options?.ifExists) {
      const result = await this._putWithCondition([prepared], options);
      return {
        processed: result.processed,
        skipped: result.skipped,
        failed: result.failed,
        conflicts: []
      };
    }

    try {
      await this.client.send(new PutCommand({TableName: this.table, Item: prepared}));
      return {processed: 1, skipped: 0, failed: [], conflicts: []};
    } catch (err) {
      return {
        processed: 0,
        skipped: 0,
        failed: [{key: this._restrictKey(prepared), reason: classifyMassOpError(err), details: err?.message, sdkError: err}],
        conflicts: []
      };
    }
  }

  async _cascadeSelfMove(srcKey, mapFn) {
    const rawItem = await this._getRawSelf(srcKey);
    if (!rawItem) return {processed: 0, skipped: 0, failed: [], conflicts: []};

    const revived = this.hooks.revive(rawItem);
    const mapped = mapFn(revived);
    if (!mapped) return {processed: 0, skipped: 1, failed: [], conflicts: []};

    const prepared = this._prepareItem(mapped);
    const srcDbKey = this._restrictKey(rawItem);

    // Phase 1: put dst ifNotExists (rename's constructive-before-destructive).
    const failure = await this._putMoveCopy(srcDbKey, prepared);
    if (failure) return {processed: 0, skipped: 0, failed: [failure], conflicts: []};

    // Phase 2: delete src. Partial failure leaves a duplicate — bucket as
    // failed so the caller knows to clean up.
    try {
      await this.client.send(new DeleteCommand(this._deleteAtVersion(srcDbKey, rawItem)));
      return {processed: 1, skipped: 0, failed: [], conflicts: []};
    } catch (err) {
      if (isConditionFailure(err)) return {processed: 0, skipped: 0, ...(await this._undoMoveCopy(srcDbKey, prepared, err))};
      return {
        processed: 0,
        skipped: 0,
        failed: [{key: srcDbKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err}],
        conflicts: []
      };
    }
  }

  async deleteAllUnder(srcKey, options) {
    this._requireStructuralCascade('deleteAllUnder');
    // Leaf-first: delete descendants before self. Self-delete deferred
    // until pagination of descendants completes.
    const queryParams = this.buildKey(srcKey);
    queryParams.TableName = this.table;
    const childrenResult = await this.deleteListByParams(queryParams, options);
    if (childrenResult.cursor) return childrenResult;
    const selfResult = await this._cascadeSelfDelete(srcKey);
    return this._mergeMassOpResults(childrenResult, selfResult);
  }

  // cloneAllUnder(srcKey, dstKey, options): uniform prefix-swap subtree
  // clone. `options.mapFn` composes after the swapPrefix shift, same as
  // `rename` / `cloneWithOverwrite`. Root-first; source stays intact.
  async cloneAllUnder(srcKey, dstKey, options) {
    this._requireStructuralCascade('cloneAllUnder');
    const keyShifter = this.swapPrefix(srcKey, dstKey);
    const mapFn = options?.mapFn ? mergeMapFn(keyShifter, options.mapFn) : keyShifter;
    return this._cascadeCloneCore(srcKey, mapFn, options);
  }

  // cloneAllUnderBy(srcKey, mapFn, options): mapFn-driven subtree clone —
  // destinations are whatever mapFn computes per item. Useful for fan-out
  // (e.g., route Austin records to CA / FL based on a property). Source
  // stays intact; same root-first / skip-on-mapFn-falsy semantics.
  async cloneAllUnderBy(srcKey, mapFn, options) {
    this._requireStructuralCascade('cloneAllUnderBy');
    return this._cascadeCloneCore(srcKey, mapFn, options);
  }

  async _cascadeCloneCore(srcKey, mapFn, options) {
    // Root-first: self before descendants. Self-clone runs only on the
    // first page (no resumeToken) so resuming doesn't re-process it.
    let selfResult;
    if (!options?.resumeToken) {
      selfResult = await this._cascadeSelfClone(srcKey, mapFn, options);
    }

    const queryParams = this.buildKey(srcKey);
    queryParams.TableName = this.table;
    const childrenResult = await this.cloneListByParams(queryParams, mapFn, options);

    return selfResult ? this._mergeMassOpResults(selfResult, childrenResult) : childrenResult;
  }

  // moveAllUnder(srcKey, dstKey, options): uniform prefix-swap subtree
  // move. `options.mapFn` composes after the swapPrefix shift. Leaf-first
  // — descendants migrate before the self node.
  async moveAllUnder(srcKey, dstKey, options) {
    this._requireStructuralCascade('moveAllUnder');
    const keyShifter = this.swapPrefix(srcKey, dstKey);
    const mapFn = options?.mapFn ? mergeMapFn(keyShifter, options.mapFn) : keyShifter;
    return this._cascadeMoveCore(srcKey, mapFn, options);
  }

  // moveAllUnderBy(srcKey, mapFn, options): mapFn-driven subtree move.
  // Destinations per item as mapFn dictates. Same leaf-first semantics;
  // source items removed after their copy lands at the mapFn-computed
  // destination.
  async moveAllUnderBy(srcKey, mapFn, options) {
    this._requireStructuralCascade('moveAllUnderBy');
    return this._cascadeMoveCore(srcKey, mapFn, options);
  }

  async _cascadeMoveCore(srcKey, mapFn, options) {
    // Leaf-first for the delete phase: process descendants first, then
    // self. Per-item copy+delete is interleaved inside `_subtreeRename`,
    // so children migrate fully before self.
    let queryParams = this.buildKey(srcKey);
    queryParams.TableName = this.table;
    queryParams = this._applyAsOf(queryParams, options?.asOf);
    const childrenResult = await this._subtreeRename(queryParams, mapFn, options);
    // The root stays as the resume anchor until every descendant has moved.
    if (childrenResult.cursor || childrenResult.failed.length || childrenResult.conflicts.length) return childrenResult;

    const selfResult = await this._cascadeSelfMove(srcKey, mapFn);
    return this._mergeMassOpResults(childrenResult, selfResult);
  }

  // Shared scan-rename loop used by `rename` and `moveAllUnder`. Emits
  // the two-phase idempotent put-ifNotExists → delete-src pattern per
  // item. See the rename docstring above for semantics.
  _subtreeRename(queryParams, mapFn, options) {
    return runPaged(this.client, queryParams, options, items => this._moveItems(items, mapFn));
  }

  async _moveItems(items, mapFn) {
    let processed = 0;
    let skipped = 0;
    /** @type {import('../mass/index.js').MassOpFailure[]} */
    const failed = [];
    /** @type {import('../mass/index.js').MassOpConflict[]} */
    const conflicts = [];

    for (const rawItem of items) {
      const srcKey = this._restrictKey(rawItem);
      const revived = this.hooks.revive(rawItem);
      const mapped = mapFn(revived);
      if (!mapped) {
        ++skipped;
        continue;
      }
      const prepared = this._prepareItem(mapped);

      const failure = await this._putMoveCopy(srcKey, prepared);
      if (failure) {
        failed.push(failure);
        continue;
      }

      try {
        await this.client.send(new DeleteCommand(this._deleteAtVersion(srcKey, rawItem)));
        ++processed;
      } catch (err) {
        if (isConditionFailure(err)) {
          const undo = await this._undoMoveCopy(srcKey, prepared, err);
          failed.push(...undo.failed);
          conflicts.push(...undo.conflicts);
          continue;
        }
        failed.push({key: srcKey, reason: classifyMassOpError(err), details: err?.message, sdkError: err});
      }
    }

    return {processed, skipped, failed, conflicts};
  }

  async delete(key, options) {
    const batch = await this.makeDelete(key, options);
    const checks = await this.hooks.checkConsistency(batch);
    return dispatchWrite(this.client, batch, checks);
  }

  // --- reads ---

  async getByKey(key, fields, options) {
    const batch = await this.makeGet(key, fields, withConsistentRead(options?.params, options));
    const data = await this.client.send(new GetCommand(batch.params));
    return this._reviveOne(data.Item, fields, options);
  }

  async getByKeys(keys, fields, options) {
    let params = this._cloneParams(withConsistentRead(options?.params, options));
    if (fields) params = addProjection(params, fields, this.projectionFieldMap, true);
    const dynamoKeys = keys.map(k => this._toKey(k));
    const items = await readByKeys(this.client, this.table, dynamoKeys, cleanParams(params), options?.retry ?? this.retry);
    // Length-preserving: `undefined` where a key had no item.
    return items.map(item => this._reviveOne(item, fields, options));
  }

  // Limit 2 tells one match from several: DynamoDB keeps no uniqueness on an
  // index key. `consistent` goes to the read that returns the row.
  async getByIndex(indexName, key, fields, options) {
    const spec = this.indices[indexName];
    const pk = spec?.type === 'lsi' ? this.keyFields[0] : spec?.pk;
    if (!pk) throw new TypeError(`getByIndex: declare the key of index '${indexName}' in options.indices`);
    const indirect = spec.indirect && !options?.ignoreIndirection;

    let params = {...options?.params, TableName: this.table, IndexName: indexName};
    if (!indirect) {
      params = withConsistentRead(params, options);
      this._checkConsistentRead(params);
      if (fields) params = addProjection(params, fields, this.projectionFieldMap, true);
    }
    const sk = spec.sk;
    params =
      sk && key[sk.name] !== undefined
        ? buildKeyCondition({name: sk.name, value: key[sk.name], kind: 'exact', pkName: pk.name, pkValue: key[pk.name]}, params)
        : buildKeyCondition({name: pk.name, value: key[pk.name], kind: 'exact'}, params);
    params.Limit = 2;

    const data = await this.client.send(new QueryCommand(cleanParams(params)));
    const [item, other] = data.Items || [];
    if (other) throw new IndexKeyNotUnique(indexName, key);
    if (!indirect || !item) return this._reviveOne(item, fields, options);
    return this.getByKey(new Raw(this._restrictKey(item)), fields, {consistent: options?.consistent, reviveItems: options?.reviveItems});
  }

  async getList(options, example, index) {
    const params = await this._buildListParams(options, true, example, index);
    return this.getListByParams(params, options);
  }

  async getListUnder(partialKey, options) {
    const params = this.buildKey(partialKey);
    params.TableName = this.table;
    return this.getListByParams(params, options);
  }

  _applySearch(params, options) {
    if (!options?.search) return params;
    return buildSearch(this.searchable, options.search, {fields: options.fields, prefix: this.searchablePrefix, caseSensitive: options.caseSensitive}, params);
  }

  // The one place options.filter / options.search / options.asOf become
  // conditions, for the list reads and the mass list methods alike.
  _applyScope(params, options) {
    if (options?.filter && options.filter.length) params = this.applyFilter(params, options.filter);
    params = this._applySearch(params, options);
    params = this._applyAsOf(params, options?.asOf);
    if (options?.sort && options.useIndex === undefined && !params.KeyConditionExpression) {
      const {pkName = 'the partition key'} = this._targetKey(params);
      throw validationError(
        'SortWithoutPartitionKey',
        `sort by '${options.sort}' needs one partition: fix '${pkName}' with an eq filter or in prepareListInput. A Scan has no order.`
      );
    }
    return this._hideDescriptor(params, options);
  }

  // A search over no searchable field adds no condition: a read lists
  // everything, but a mass op must not write to everything.
  _applyMassScope(params, options) {
    if (options?.search && !this._applySearch({}, options).FilterExpression) {
      throw Object.assign(new Error("'search' covers no searchable field, so the operation would run unscoped. Check options.searchable and 'fields'."), {
        status: 400,
        code: 'BadSearch'
      });
    }
    return cleanParams(this._applyScope(params, options));
  }

  // `runPaged` for the methods that write rows back. A partial index gives the
  // keys alone, and the rows come from the base table a batch at a time, since
  // one page of keys can stand for more rows than memory holds.
  _runPagedRows(params, options, onPage) {
    const isPartial = this._isPartialIndex(params);
    const p = this._cloneParams(params);
    const scoped = this._applyMassScope(isPartial ? this._projectKeys(p) : p, options);
    if (!isPartial) return runPaged(this.client, scoped, options, onPage);

    return runPaged(this.client, scoped, options, async entries => {
      let total = this._mergeMassOpResults({}, {});
      for (let offset = 0; offset < entries.length; offset += BATCH_GET_LIMIT) {
        const rows = await this._readBaseRows(entries.slice(offset, offset + BATCH_GET_LIMIT), params, options);
        if (rows.length) total = this._mergeMassOpResults(total, await onPage(rows));
      }
      return total;
    });
  }

  // The options that shape the request of a list, whoever built `params`.
  _shapeListParams(params, options) {
    let p = withConsistentRead(params, options);
    if (options?.descending) p = {...p, ScanIndexForward: false};
    if (options?.keysOnly) {
      p = this._cloneParams(p);
      delete p.ProjectionExpression;
      const names = this.keyFields.map(field => field.name);
      p = addProjection(p, names, null, true);
    }
    return p;
  }

  _prepareListParams(params, options) {
    this._checkConsistentRead(params);
    const isIndirect = this._isIndirect(params, options);
    let activeParams = this._cloneParams(params);
    if (isIndirect) activeParams = this._projectKeys(activeParams);
    return {activeParams: cleanParams(this._applyScope(activeParams, options)), isIndirect};
  }

  // Indirect second hop + revive — shared tail of getListByParams / getPageByParams.
  async _finishList(result, params, options, isIndirect) {
    const fields = options?.keysOnly ? undefined : options?.fields;
    if (isIndirect && result.data.length) {
      const baseParams = fields ? addProjection(this._cloneParams(params), fields, this.projectionFieldMap, true) : params;
      result.data = await this._readBaseRows(result.data, baseParams, options);
    }

    result.data = result.data.map(item => this._reviveOne(item, fields, options));
    return result;
  }

  async getListByParams(params, options) {
    params = this._shapeListParams(params, options);
    const {activeParams, isIndirect} = this._prepareListParams(params, options);
    const needTotal = options?.needTotal !== false;
    const result = await paginateList(this.client, activeParams, options, needTotal);
    return this._finishList(result, params, options, isIndirect);
  }

  // --- cursor paging (native LastEvaluatedKey; constant cost per page) ---

  async getPage(options, example, index) {
    const params = await this._buildListParams(options, true, example, index);
    return this.getPageByParams(params, options);
  }

  async getPageByParams(params, options) {
    params = this._shapeListParams(params, options);
    const {activeParams, isIndirect} = this._prepareListParams(params, options);
    const result = await cursorList(this.client, activeParams, options);
    return this._finishList(result, params, options, isIndirect);
  }

  // --- async iterators over every page ---

  async *iterateList(options, example, index) {
    const params = await this._buildListParams(options, true, example, index);
    yield* this.iterateListByParams(params, options);
  }

  async *iterateListUnder(partialKey, options) {
    const params = this.buildKey(partialKey);
    params.TableName = this.table;
    yield* this.iterateListByParams(params, options);
  }

  async *iterateListByParams(params, options) {
    params = this._shapeListParams(params, options);
    const {activeParams, isIndirect} = this._prepareListParams(params, options);
    for await (const page of iterateList(this.client, activeParams)) {
      const items = /** @type {Record<string, unknown>[]} */ (page.Items || []);
      // One page of index entries can stand for more rows than memory holds.
      const size = isIndirect ? BATCH_GET_LIMIT : items.length;
      for (let offset = 0; offset < items.length; offset += size) {
        const {data} = await this._finishList({data: items.slice(offset, offset + size)}, params, options, isIndirect);
        yield* data;
      }
    }
  }

  // --- mass writes ---

  async putItems(items, options) {
    const strategy = options?.strategy || 'native';
    if (strategy === 'sequential') {
      let processed = 0;
      for (const item of items) {
        await this.put(item, {force: true, params: options?.params});
        ++processed;
      }
      return {processed};
    }
    // Native (BatchWriteItem) path: apply versionField before prepare so
    // first-write items get `_version: 1` and round-trips bump. No OC
    // condition is enforced (BatchWriteItem doesn't support ConditionExpression
    // per-item) — callers needing OC should use `put` / `strategy: 'sequential'`.
    const processed = await writeItems(
      this.client,
      this.table,
      items,
      item => {
        const {item: versioned} = this._applyVersionToItem(item);
        return this._prepareItem(versioned);
      },
      options?.retry ?? this.retry
    );
    return {processed};
  }

  async deleteByKeys(keys, options) {
    const strategy = options?.strategy || 'native';
    if (strategy === 'sequential') {
      let processed = 0;
      for (const key of keys) {
        await this.delete(key, {params: options?.params});
        ++processed;
      }
      return {processed};
    }
    const dynamoKeys = keys.map(k => this._toKey(k));
    const processed = await deleteByKeys(this.client, this.table, dynamoKeys, options?.retry ?? this.retry);
    return {processed};
  }

  async deleteListByParams(params, options) {
    const p = this._applyMassScope(addProjection(this._cloneParams(params), this.primaryKeyAttrs.join(','), null, true), options);

    const retry = options?.retry ?? this.retry;
    return runPaged(this.client, p, options, async items => {
      const keys = items.map(item => this._restrictKey(item)).filter(Boolean);
      if (!keys.length) return {processed: 0};
      /** @type {{action: 'delete', params: any}[]} */
      const batch = keys.map(key => ({action: 'delete', params: {TableName: this.table, Key: key}}));
      const processed = await applyBatch(this.client, batch, retry && {options: {retry}});
      return {processed};
    });
  }

  async cloneByKeys(keys, mapFn, options) {
    const dynamoKeys = keys.map(k => this._toKey(k));
    const items = await readByKeys(this.client, this.table, dynamoKeys, undefined, options?.retry ?? this.retry);
    const cloned = items.filter(Boolean).map(item => {
      const revived = this.hooks.revive(item);
      const mapped = mapFn(revived);
      return mapped ? this._prepareItem(mapped) : null;
    });
    const valid = cloned.filter(Boolean);
    if (!valid.length) return {processed: 0};

    // Conditions → per-item PutItem + ConditionExpression. BatchWriteItem
    // doesn't support conditions, so the caller trades batching for
    // "don't overwrite" / "only update existing" semantics.
    if (options?.ifNotExists || options?.ifExists) {
      const result = await this._putWithCondition(valid, options);
      return {processed: result.processed, skipped: result.skipped, failed: result.failed, conflicts: []};
    }

    const processed = await writeItems(this.client, this.table, valid, undefined, options?.retry ?? this.retry);
    return {processed};
  }

  async cloneListByParams(params, mapFn, options) {
    const useConditionPath = options?.ifNotExists || options?.ifExists;
    const retry = options?.retry ?? this.retry;

    return this._runPagedRows(params, options, async items => {
      const prepared = items
        .map(item => {
          const revived = this.hooks.revive(item);
          const mapped = mapFn(revived);
          return mapped ? this._prepareItem(mapped) : null;
        })
        .filter(Boolean);
      if (!prepared.length) return {processed: 0};

      if (useConditionPath) {
        return this._putWithCondition(prepared, options);
      }

      /** @type {{action: 'put', params: any}[]} */
      const batch = prepared.map(item => ({action: 'put', params: {TableName: this.table, Item: item}}));
      const processed = await applyBatch(this.client, batch, retry && {options: {retry}});
      return {processed};
    });
  }

  // Per-item PutItem with ConditionExpression. Used by clone when
  // ifNotExists / ifExists is set. ConditionalCheckFailed is bucketed
  // into `skipped` (expected outcome of the caller's semantic — "only
  // if absent" or "only if present"); other SDK errors are bucketed
  // into `failed` with `reason: 'ConditionalCheckFailed'` remapped to
  // the underlying AWS reason. Throws on errors unrelated to a single
  // item (network, auth) so callers don't silently continue.
  async _putWithCondition(items, options) {
    const invert = Boolean(options?.ifNotExists); // _checkExistence(p, true) → attribute_not_exists
    let processed = 0;
    let skipped = 0;
    /** @type {import('../mass/index.js').MassOpFailure[]} */
    const failed = [];
    for (const item of items) {
      const p = {TableName: this.table, Item: item};
      const withCondition = this._checkExistence(p, invert);
      try {
        await this.client.send(new PutCommand(withCondition));
        ++processed;
      } catch (err) {
        if (isConditionFailure(err)) {
          ++skipped;
          continue;
        }
        // Non-CCF errors that are clearly per-item (ValidationException,
        // ProvisionedThroughputExceeded) get bucketed; other errors
        // (network, auth) re-throw so the caller sees them.
        const reason = err?.name;
        if (reason === 'ValidationException' || reason === 'ProvisionedThroughputExceededException') {
          failed.push({key: this._restrictKey(item), reason, details: err?.message, sdkError: err});
          continue;
        }
        throw err;
      }
    }
    return {processed, skipped, failed};
  }

  async moveByKeys(keys, mapFn, options) {
    const retry = options?.retry ?? this.retry;
    const dynamoKeys = keys.map(k => this._toKey(k));
    const items = await readByKeys(this.client, this.table, dynamoKeys, undefined, retry);
    const valid = items.filter(Boolean);
    if (!valid.length) return {processed: 0};
    // BatchWriteItem takes no condition: a declared version moves item by item.
    if (this.versionField) return this._moveItems(valid, mapFn);

    let processed = 0;
    for (let i = 0; i < valid.length; i += MOVE_CHUNK) {
      const slice = valid.slice(i, i + MOVE_CHUNK);
      // Pair put + delete per item so a falsy mapFn result drops BOTH legs —
      // otherwise the source is deleted without the transformed copy being written.
      const pairs = [];
      for (const item of slice) {
        const revived = this.hooks.revive(item);
        const mapped = mapFn(revived);
        if (!mapped) continue;
        pairs.push({put: this._prepareItem(mapped), key: this._restrictKey(item)});
      }
      if (!pairs.length) continue;
      /** @type {{action: 'put', params: any}[]} */
      const puts = pairs.map(({put}) => ({action: 'put', params: {TableName: this.table, Item: put}}));
      /** @type {{action: 'delete', params: any}[]} */
      const deletes = pairs.map(({key}) => ({action: 'delete', params: {TableName: this.table, Key: key}}));
      processed += await applyBatch(this.client, [...puts, ...deletes], retry && {options: {retry}});
    }
    return {processed};
  }

  async moveListByParams(params, mapFn, options) {
    if (this.versionField) return this._runPagedRows(params, options, items => this._moveItems(items, mapFn));

    const retry = options?.retry ?? this.retry;
    return this._runPagedRows(params, options, async items => {
      let processed = 0;
      for (let offset = 0; offset < items.length; offset += MOVE_CHUNK) {
        const slice = items.slice(offset, offset + MOVE_CHUNK);
        // Pair put + delete per item so a falsy mapFn drops BOTH legs —
        // otherwise the source gets deleted without its transformed copy being written.
        const pairs = [];
        for (const item of slice) {
          const revived = this.hooks.revive(item);
          const mapped = mapFn(revived);
          if (!mapped) continue;
          pairs.push({put: this._prepareItem(mapped), key: this._restrictKey(item)});
        }
        if (!pairs.length) continue;
        /** @type {{action: 'put', params: any}[]} */
        const puts = pairs.map(({put}) => ({action: 'put', params: {TableName: this.table, Item: put}}));
        /** @type {{action: 'delete', params: any}[]} */
        const deletes = pairs.map(({key}) => ({action: 'delete', params: {TableName: this.table, Key: key}}));
        processed += await applyBatch(this.client, [...puts, ...deletes], retry && {options: {retry}});
      }
      return {processed};
    });
  }

  // --- single clone / move ---

  async clone(key, mapFn, options) {
    const item = await this.getByKey(key, undefined, {...forRead(options), reviveItems: true});
    if (item === undefined) return undefined;
    const cloned = mapFn ? mapFn(item) : item;
    if (options?.force) {
      await this.put(cloned, {force: true, params: options?.params});
    } else {
      await this.post(cloned, {params: options?.params});
    }
    return cloned;
  }

  async move(key, mapFn, options) {
    const item = await this.getByKey(key, undefined, {...forRead(options), reviveItems: true});
    if (item === undefined) return undefined;
    const cloned = mapFn ? mapFn(item) : item;

    const writeBatch = options?.force ? await this.makePut(cloned, {force: true, params: options?.params}) : await this.makePost(cloned);
    const writeChecks = await this.hooks.checkConsistency(writeBatch);
    const deleteBatch = await this.makeDelete(key, {
      params: options?.params,
      expectedVersion: this._applyVersionToItem(item).observed,
      conditions: options?.conditions
    });
    const deleteChecks = await this.hooks.checkConsistency(deleteBatch);

    await applyTransaction(this.client, writeChecks, writeBatch, deleteChecks, deleteBatch);
    return cloned;
  }

  // --- list params helper ---

  async _buildListParams(options, project, example, index) {
    // Resolve the effective index. Precedence:
    //   1. Explicit `index` argument (from REST handler or caller).
    //   2. `options.useIndex` override.
    //   3. `options.sort` → `findIndexForSort` (throws on no match).
    let resolvedIndex = index;
    if (resolvedIndex === undefined) {
      if (options?.useIndex !== undefined) {
        resolvedIndex = options.useIndex;
      } else if (options?.sort) {
        resolvedIndex = this.findIndexForSort(options.sort, options.filter);
      }
    }

    let p = this.hooks.prepareListInput(example || {}, resolvedIndex);
    p = withConsistentRead(this._cloneParams(p), options);
    if (resolvedIndex) p.IndexName = resolvedIndex;
    if (project && options?.fields && !options.keysOnly) p = addProjection(p, options.fields, this.projectionFieldMap);
    // `descending` and `keysOnly` are applied by the *ByParams methods
    // (`_shapeListParams`), which these params go to.
    // options.filter / options.search are not applied here: the *ListByParams
    // method that takes these params does it (`_applyScope`), so it needs
    // the same options.
    return p;
  }
}

// Deprecated aliases — removed in a future minor (3.3.0 or 4.0.0). The 3.2.0
// naming cleanup unified the verb+qualifier pattern across the Adapter
// surface (individual / bulk-individual / list).
const warnedAliases = Object.create(null);
const warnOnce = (oldName, newName) => {
  if (warnedAliases[oldName]) return;
  warnedAliases[oldName] = true;
  console.warn(`dynamodb-toolkit: Adapter.${oldName} is deprecated, use Adapter.${newName}.`);
};
// cast: TS 7 checkJs no longer infers expando prototype members as declarations
const proto = /** @type {any} */ (Adapter.prototype);
proto.putAll = function (items, options) {
  warnOnce('putAll', 'putItems');
  return this.putItems(items, options);
};
proto.getAll = function (options, example, index) {
  warnOnce('getAll', 'getList');
  return this.getList(options, example, index);
};
proto.getAllByParams = function (params, options) {
  warnOnce('getAllByParams', 'getListByParams');
  return this.getListByParams(params, options);
};
proto.deleteAllByParams = function (params, options) {
  warnOnce('deleteAllByParams', 'deleteListByParams');
  return this.deleteListByParams(params, options);
};
proto.cloneAllByParams = function (params, mapFn, options) {
  warnOnce('cloneAllByParams', 'cloneListByParams');
  return this.cloneListByParams(params, mapFn, options);
};
proto.moveAllByParams = function (params, mapFn, options) {
  warnOnce('moveAllByParams', 'moveListByParams');
  return this.moveListByParams(params, mapFn, options);
};
