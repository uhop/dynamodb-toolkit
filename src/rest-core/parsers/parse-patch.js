// @ts-self-types="./parse-patch.d.ts"
// Split a wire-format patch body into {patch, options} for buildUpdate.
// Body shape: {field: value, _delete: [...], _separator: '.', _arrayOps: [...]}.
// metaPrefix configurable; default '_'.

const isPath = path => typeof path === 'string' && path !== '';
const hasIndex = op => Number.isInteger(op.index) && op.index >= 0;
const hasValue = op => op.value !== undefined;
const hasValues = op => Array.isArray(op.values);

const ARRAY_OPS = new Map([
  ['append', hasValues],
  ['prepend', hasValues],
  ['setAtIndex', op => hasIndex(op) && hasValue(op)],
  ['removeAtIndex', hasIndex],
  ['add', hasValue]
]);

const isArrayOp = op => isPath(op?.path) && Boolean(ARRAY_OPS.get(op.op)?.(op));

// The body is untrusted, and `buildUpdate` writes an op's index into the
// expression as it is.
const requireEvery = (list, isValid, name) => {
  const index = list.findIndex(entry => !isValid(entry));
  if (index >= 0) throw Object.assign(new Error(`Invalid entry ${index} in '${name}'`), {status: 400, code: 'BadPatch'});
  return list;
};

export const parsePatch = (body, options = {}) => {
  const metaPrefix = options.metaPrefix || '_';
  // Null-prototype accumulators: a body key of '__proto__' would otherwise
  // invoke the prototype setter on a plain `{}` and pollute the result's chain.
  const patch = Object.create(null);
  const patchOptions = Object.create(null);

  if (!body || typeof body !== 'object') return {patch, options: patchOptions};

  for (const key of Object.keys(body)) {
    if (!key.startsWith(metaPrefix)) {
      patch[key] = body[key];
      continue;
    }
    const meta = key.slice(metaPrefix.length);
    switch (meta) {
      case 'delete':
        if (Array.isArray(body[key])) patchOptions.delete = requireEvery(body[key], isPath, key);
        break;
      case 'separator':
        if (typeof body[key] === 'string' && body[key]) patchOptions.separator = body[key];
        break;
      case 'arrayOps':
        if (Array.isArray(body[key])) patchOptions.arrayOps = requireEvery(body[key], isArrayOp, key);
        break;
      default:
        // Unknown meta keys are silently dropped; caller may inspect raw body if needed.
        break;
    }
  }
  return {patch, options: patchOptions};
};
