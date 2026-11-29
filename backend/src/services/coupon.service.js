const Coupon = require('../models/Coupon');
const ApiError = require('../utils/ApiError');
const { parsePagination, buildMeta } = require('../utils/pagination');

async function create(payload) {
  return Coupon.create(payload);
}

async function list(query) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {};
  if (query.isActive !== undefined) filter.isActive = query.isActive;

  const [items, total] = await Promise.all([
    Coupon.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Coupon.countDocuments(filter),
  ]);

  return { items, meta: buildMeta({ page, limit, total }) };
}

async function getById(id) {
  const coupon = await Coupon.findById(id);
  if (!coupon) {
    throw ApiError.notFound('Coupon not found');
  }
  return coupon;
}

async function update(id, payload) {
  const coupon = await getById(id);
  Object.assign(coupon, payload);
  await coupon.save();
  return coupon;
}

async function remove(id) {
  const coupon = await getById(id);
  await coupon.deleteOne();
}

/**
 * Computes the discount a coupon grants against a given subtotal, without
 * mutating anything. Percentage coupons are capped by `maxDiscount` (if
 * set); fixed coupons can never discount more than the subtotal itself.
 */
function computeDiscount(coupon, subtotal) {
  let discount = coupon.type === 'percentage' ? subtotal * (coupon.value / 100) : coupon.value;

  if (coupon.type === 'percentage' && coupon.maxDiscount != null) {
    discount = Math.min(discount, coupon.maxDiscount);
  }
  discount = Math.min(discount, subtotal);

  return Number(discount.toFixed(2));
}

/**
 * Validates a coupon code against the given subtotal and returns the
 * coupon plus the discount it grants. Throws a descriptive 400 for any
 * reason the coupon can't be applied (not found, expired, exhausted,
 * subtotal too low) rather than a generic failure.
 */
async function validate(code, subtotal) {
  const coupon = await Coupon.findOne({ code: code.trim().toUpperCase() });
  if (!coupon || !coupon.isActive) {
    throw ApiError.badRequest('Invalid coupon code');
  }
  if (coupon.expiresAt && coupon.expiresAt < new Date()) {
    throw ApiError.badRequest('This coupon has expired');
  }
  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) {
    throw ApiError.badRequest('This coupon has reached its usage limit');
  }
  if (subtotal < coupon.minSubtotal) {
    throw ApiError.badRequest(
      `This coupon requires a subtotal of at least $${coupon.minSubtotal.toFixed(2)}`,
    );
  }

  return { coupon, discount: computeDiscount(coupon, subtotal) };
}

/**
 * Consumes one use of a coupon, atomically. `validate` only reads
 * `usedCount`, so two checkouts racing for the last use of a coupon would
 * both pass it; the usage-limit check is therefore repeated inside the
 * same conditional `updateOne` that increments the counter, and the
 * loser gets the same 400 as if the limit had already been reached.
 */
async function redeem(couponId) {
  const result = await Coupon.updateOne(
    {
      _id: couponId,
      isActive: true,
      $or: [{ usageLimit: null }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }],
    },
    { $inc: { usedCount: 1 } },
  );
  if (result.modifiedCount !== 1) {
    throw ApiError.badRequest('This coupon has reached its usage limit');
  }
}

/**
 * Gives back one use of a coupon (an order that used it was cancelled or
 * never completed). Looked up by code because orders only store the code;
 * never takes `usedCount` below zero, and is a no-op if the coupon has
 * since been deleted.
 */
async function release(code) {
  if (!code) return;
  await Coupon.updateOne(
    { code: String(code).trim().toUpperCase(), usedCount: { $gt: 0 } },
    { $inc: { usedCount: -1 } },
  );
}

module.exports = {
  create,
  list,
  getById,
  update,
  remove,
  validate,
  redeem,
  release,
  computeDiscount,
};
