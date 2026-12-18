// @ts-self-types="./expand-fields.d.ts"
// Expand the `*keys` wildcard of `?fields=` into the adapter's key fields. An
// unknown wildcard is refused: no attribute has that name.

export const expandFields = (fields, keyFields) => {
  if (!fields) return fields;
  const names = fields.flatMap(field => {
    if (!field.startsWith('*')) return [field];
    if (field !== '*keys') {
      throw Object.assign(new Error(`Unknown fields wildcard '${field}'. Supported: '*keys'.`), {status: 400, code: 'BadFields'});
    }
    return keyFields.map(({name}) => name);
  });
  return [...new Set(names)];
};
