/**
 * Copies only the listed keys that are actually present on `source`.
 * Services use it to decide which request-body fields may reach a model:
 * validators only check the fields they know about, so passing `req.body`
 * straight to `Model.create`/`Object.assign` would let a caller set any
 * other schema path (`isVerified`, `ratingAverage`, `owner`, ...).
 *
 * Explicit `null`/empty values are kept, so clearing a field still works.
 */
function pickFields(source, fields) {
  const picked = {};
  for (const field of fields) {
    if (source && Object.hasOwn(source, field) && source[field] !== undefined) {
      picked[field] = source[field];
    }
  }
  return picked;
}

module.exports = pickFields;
