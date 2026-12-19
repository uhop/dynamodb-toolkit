// @ts-self-types="./build-mass-result.d.ts"
// Build the wire body for a mass-operation result. Additive over the
// historical `{processed: N}` shape: skipped / failed / conflicts / cursor
// appear only when present, so unaffected consumers see no change. An entry's
// `sdkError` stays in the process: it carries request IDs and SDK internals.

const forWire = ({sdkError, ...entry}) => entry;

export const buildMassResult = r => {
  const out = {processed: r?.processed ?? 0};
  if (r?.skipped) out.skipped = r.skipped;
  if (r?.failed?.length) out.failed = r.failed.map(forWire);
  if (r?.conflicts?.length) out.conflicts = r.conflicts.map(forWire);
  if (r?.cursor) out.cursor = r.cursor;
  return out;
};
