const Order = require('../models/Order');
const Payment = require('../models/Payment');
const Delivery = require('../models/Delivery');
const Medicine = require('../models/Medicine');
const cartService = require('./cart.service');
const couponService = require('./coupon.service');
const paymentGateway = require('./paymentGateway.service');
const notificationService = require('./notification.service');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const generateOrderNumber = require('../utils/generateOrderNumber');
const { parsePagination, buildMeta } = require('../utils/pagination');

const DELIVERY_FEE = 2;
const FREE_DELIVERY_THRESHOLD = 50;
const TAX_RATE = 0.02;

const MANUAL_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'],
  preparing: ['cancelled'],
};

const CANCELLABLE_STATUSES = ['pending', 'confirmed', 'preparing'];

async function createUniqueOrderNumber() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateOrderNumber();
    const exists = await Order.exists({ orderNumber: candidate });
    if (!exists) {
      return candidate;
    }
  }
  throw new Error('Failed to generate a unique order number');
}

/**
 * Prices the user's current cart: validates every item is still
 * available/in stock, applies an optional coupon, and computes the full
 * subtotal/delivery-fee/tax/discount/total breakdown. Shared by both
 * `quote` (preview, no side effects) and `checkout` (persists an order),
 * so the two can never drift apart on how a total is calculated.
 */
async function priceCart(userId, couponCode) {
  const populatedCart = await cartService.getCart(userId);

  if (populatedCart.items.length === 0) {
    throw ApiError.badRequest('Your cart is empty');
  }

  const medicines = await Medicine.find({
    _id: { $in: populatedCart.items.map((item) => item.medicine._id) },
  });
  const medicineMap = new Map(medicines.map((m) => [String(m._id), m]));

  const items = [];
  let prescriptionRequired = false;

  for (const cartItem of populatedCart.items) {
    const medicine = medicineMap.get(String(cartItem.medicine._id));
    if (!medicine || !medicine.isActive) {
      throw ApiError.badRequest(`${cartItem.medicine.name} is no longer available`);
    }
    if (cartItem.quantity > medicine.stock) {
      throw ApiError.badRequest(`Only ${medicine.stock} unit(s) of ${medicine.name} available`);
    }
    if (medicine.requiresPrescription) {
      prescriptionRequired = true;
    }

    items.push({
      medicine: medicine._id,
      pharmacy: medicine.pharmacy,
      name: medicine.name,
      unit: medicine.unit,
      price: cartItem.unitPrice,
      quantity: cartItem.quantity,
      lineTotal: cartItem.lineTotal,
    });
  }

  const subtotal = Number(items.reduce((sum, item) => sum + item.lineTotal, 0).toFixed(2));

  let coupon = null;
  let discount = 0;
  if (couponCode) {
    const result = await couponService.validate(couponCode, subtotal);
    coupon = result.coupon;
    discount = result.discount;
  }

  const deliveryFee = subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_FEE;
  const tax = Number((subtotal * TAX_RATE).toFixed(2));
  const total = Number(Math.max(0, subtotal - discount + deliveryFee + tax).toFixed(2));

  return { items, subtotal, deliveryFee, tax, discount, total, prescriptionRequired, coupon };
}

/** Puts the given order/cart items' quantities back on the shelf. */
async function restoreStock(items) {
  await Promise.all(
    items.map((item) =>
      item.medicine
        ? Medicine.updateOne({ _id: item.medicine }, { $inc: { stock: item.quantity } })
        : Promise.resolve(),
    ),
  );
}

/**
 * Decrements stock for every priced item, but atomically and
 * conditionally per item (`stock: { $gte: quantity }` in the same
 * `findOneAndUpdate`) rather than a blind `$inc`. Two concurrent
 * checkouts racing for the last unit of a medicine would otherwise both
 * pass `priceCart`'s stock check (a plain read) and then both decrement,
 * taking stock negative. If any item's guard fails, everything already
 * decremented in this call is rolled back before throwing, so a failed
 * checkout never leaves stock partially deducted.
 *
 * No multi-document transaction is used here — this environment's
 * MongoDB instance isn't a replica set, so transactions aren't
 * available — but each individual `findOneAndUpdate` is still atomic,
 * which is what actually prevents the oversell.
 */
async function decrementStockAtomically(items) {
  const applied = [];
  for (const item of items) {
    const updated = await Medicine.findOneAndUpdate(
      { _id: item.medicine, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity } },
    );
    if (!updated) {
      await restoreStock(applied);
      throw ApiError.badRequest(
        `${item.name} no longer has enough stock available. Please update your cart and try again.`,
      );
    }
    applied.push(item);
  }
}

async function quote(userId, { couponCode } = {}) {
  const priced = await priceCart(userId, couponCode);
  return {
    subtotal: priced.subtotal,
    deliveryFee: priced.deliveryFee,
    tax: priced.tax,
    discount: priced.discount,
    total: priced.total,
    prescriptionRequired: priced.prescriptionRequired,
    couponCode: priced.coupon?.code ?? null,
  };
}

async function checkout(
  userId,
  { deliveryAddress, paymentMethod, prescriptionImage, couponCode, payerPhone },
) {
  const cart = await cartService.getOrCreateCart(userId);
  const priced = await priceCart(userId, couponCode);

  if (priced.prescriptionRequired && !prescriptionImage) {
    throw ApiError.badRequest(
      'One or more items require a prescription. Please attach a prescription image.',
    );
  }

  if (['zaad', 'edahab'].includes(paymentMethod) && !payerPhone) {
    throw ApiError.badRequest('payerPhone is required for Zaad and e-Dahab payments');
  }

  await decrementStockAtomically(priced.items);

  // Everything after the stock decrement is compensated on failure, so a
  // checkout that fails part-way (coupon used up by a concurrent order, a
  // gateway or database error) never leaves stock deducted, a coupon use
  // consumed, or a half-created order with no payment/delivery behind it.
  const created = { couponRedeemed: false, order: null, payment: null, delivery: null };
  try {
    if (priced.coupon) {
      await couponService.redeem(priced.coupon._id);
      created.couponRedeemed = true;
    }

    const orderNumber = await createUniqueOrderNumber();

    created.order = await Order.create({
      orderNumber,
      user: userId,
      items: priced.items,
      subtotal: priced.subtotal,
      deliveryFee: priced.deliveryFee,
      tax: priced.tax,
      discount: priced.discount,
      couponCode: priced.coupon?.code ?? null,
      total: priced.total,
      deliveryAddress,
      paymentMethod,
      prescriptionRequired: priced.prescriptionRequired,
      prescriptionImage: prescriptionImage || '',
    });
    const { order } = created;

    const gateway = paymentGateway.getGateway(paymentMethod);
    const gatewayResult = await gateway.initiate({
      amount: priced.total,
      currency: 'USD',
      reference: order.orderNumber,
      payerPhone,
    });

    created.payment = await Payment.create({
      order: order._id,
      user: userId,
      method: paymentMethod,
      amount: priced.total,
      status: gatewayResult.status,
      providerReference: gatewayResult.providerReference,
      payerPhone: payerPhone || '',
      rawResponse: gatewayResult.rawResponse,
      attemptHistory: [
        { providerReference: gatewayResult.providerReference, status: gatewayResult.status },
      ],
    });

    created.delivery = await Delivery.create({
      order: order._id,
      address: deliveryAddress,
    });
  } catch (err) {
    await rollbackCheckout(priced, created);
    throw err;
  }

  cart.items = [];
  await cart.save();

  return { order: created.order, payment: created.payment, delivery: created.delivery };
}

/**
 * Undoes the side effects of a checkout that failed after stock was
 * decremented. Each step is attempted independently and logged on
 * failure, so one failed cleanup step doesn't skip the others or mask
 * the original checkout error.
 */
async function rollbackCheckout(priced, created) {
  const steps = [];
  if (created.delivery) steps.push(() => Delivery.deleteOne({ _id: created.delivery._id }));
  if (created.payment) steps.push(() => Payment.deleteOne({ _id: created.payment._id }));
  if (created.order) steps.push(() => Order.deleteOne({ _id: created.order._id }));
  steps.push(() => restoreStock(priced.items));
  if (created.couponRedeemed) steps.push(() => couponService.release(priced.coupon.code));

  for (const step of steps) {
    try {
      await step();
    } catch (cleanupErr) {
      logger.error('Failed to roll back part of a failed checkout', { error: cleanupErr });
    }
  }
}

/**
 * A pharmacist can act on any order platform-wide, not just ones
 * containing their own pharmacy's items — order fulfillment (confirm,
 * prepare, cancel/mark-out-of-stock, assign a delivery rider, confirm a
 * payment) is treated as a shared staff responsibility across pharmacies
 * rather than siloed per-pharmacy, so pharmacists never have to hand off
 * to an admin just to move someone else's order along.
 */
function userCanAccessOrder(order, actingUser) {
  if (actingUser.role === 'admin' || actingUser.role === 'pharmacist') return true;
  if (String(order.user._id || order.user) === String(actingUser._id)) return true;
  return false;
}

async function list(actingUser, query) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {};

  if (actingUser.role === 'customer') {
    filter.user = actingUser._id;
  }
  // admin and pharmacist: no filter, both see every order

  if (query.status) {
    filter.status = query.status;
  }

  const [items, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
  ]);

  return { items, meta: buildMeta({ page, limit, total }) };
}

async function getById(id, actingUser) {
  const order = await Order.findById(id).populate('user', 'name email phone');
  if (!order) {
    throw ApiError.notFound('Order not found');
  }
  if (!userCanAccessOrder(order, actingUser)) {
    throw ApiError.forbidden('You do not have permission to view this order');
  }
  return order;
}

async function updateStatus(id, targetStatus, actingUser) {
  const order = await Order.findById(id);
  if (!order) {
    throw ApiError.notFound('Order not found');
  }
  if (!userCanAccessOrder(order, actingUser) || actingUser.role === 'customer') {
    throw ApiError.forbidden('You do not have permission to update this order');
  }

  const allowed = MANUAL_TRANSITIONS[order.status] || [];
  if (!allowed.includes(targetStatus)) {
    throw ApiError.badRequest(`Cannot transition order from "${order.status}" to "${targetStatus}"`);
  }

  if (targetStatus === 'cancelled') {
    return cancel(id, actingUser);
  }

  // Conditional on the status the transition was validated against, so a
  // concurrent cancellation (which has already restocked the items) can't
  // be overwritten by a stale "confirmed"/"preparing" save.
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    { $set: { status: targetStatus }, $push: { statusHistory: { status: targetStatus } } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    throw ApiError.conflict('This order was updated by someone else. Refresh and try again.');
  }
  return updated;
}

async function cancel(id, actingUser) {
  const order = await Order.findById(id);
  if (!order) {
    throw ApiError.notFound('Order not found');
  }
  if (!userCanAccessOrder(order, actingUser)) {
    throw ApiError.forbidden('You do not have permission to cancel this order');
  }
  if (!CANCELLABLE_STATUSES.includes(order.status)) {
    throw ApiError.badRequest(`Order in status "${order.status}" can no longer be cancelled`);
  }

  // Claim the cancellation atomically before restocking. With a plain
  // read-then-save, two cancel requests arriving together (a double tap,
  // or the customer and a pharmacist at the same time) both passed the
  // status check above and both put the items back, inflating stock.
  const cancelledAt = new Date();
  const cancelled = await Order.findOneAndUpdate(
    { _id: order._id, status: { $in: CANCELLABLE_STATUSES } },
    {
      $set: { status: 'cancelled', cancelledAt },
      $push: { statusHistory: { status: 'cancelled', at: cancelledAt } },
    },
    { returnDocument: 'after' },
  );
  if (!cancelled) {
    const current = await Order.findById(order._id).select('status');
    throw ApiError.badRequest(
      `Order in status "${current?.status ?? order.status}" can no longer be cancelled`,
    );
  }

  await restoreStock(cancelled.items);
  // A cancelled order didn't really use its coupon, so give the use back
  // (otherwise a single-use coupon is lost for good if the order is cancelled).
  await couponService.release(cancelled.couponCode);

  const payment = await Payment.findOne({ order: cancelled._id });
  if (payment) {
    payment.status = payment.status === 'completed' ? 'refunded' : 'cancelled';
    await payment.save();
  }

  const delivery = await Delivery.findOne({ order: cancelled._id });
  if (delivery && delivery.status !== 'delivered') {
    delivery.status = 'cancelled';
    delivery.statusHistory.push({ status: 'cancelled' });
    await delivery.save();
  }

  await notificationService.notifyOrderCancelled(cancelled);

  return cancelled;
}

async function markDelivered(orderId) {
  const order = await Order.findById(orderId);
  if (!order) return null;
  order.status = 'delivered';
  order.deliveredAt = new Date();
  order.statusHistory.push({ status: 'delivered' });
  await order.save();
  return order;
}

async function markOutForDelivery(orderId) {
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: { $nin: ['out_for_delivery', 'delivered', 'cancelled'] } },
    {
      $set: { status: 'out_for_delivery' },
      $push: { statusHistory: { status: 'out_for_delivery' } },
    },
    { returnDocument: 'after' },
  );
  return updated || Order.findById(orderId);
}

/**
 * Assigning a rider to a delivery is itself a strong, unambiguous signal
 * that the order is no longer just "pending" review — it's being
 * fulfilled. Rather than requiring a pharmacist/admin to separately click
 * through "Mark Confirmed" then "Mark Preparing" before the assignment
 * has any visible effect on the order, assigning a rider auto-advances a
 * still-pending/confirmed order straight to "preparing". Only touches
 * orders that haven't already moved further on their own (preparing,
 * out_for_delivery, delivered, cancelled are all left alone).
 */
async function markPreparing(orderId) {
  // Conditional update, so an order cancelled at the same moment a rider
  // is assigned stays cancelled instead of being revived as "preparing".
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: ['pending', 'confirmed'] } },
    { $set: { status: 'preparing' }, $push: { statusHistory: { status: 'preparing' } } },
    { returnDocument: 'after' },
  );
  return updated || Order.findById(orderId);
}

/**
 * Used when the rider gives up an in-flight delivery (see
 * `delivery.service.js#releaseDelivery`): the order is no longer on its
 * way, so it goes back to "preparing", where staff can assign a new rider
 * or cancel it. Conditional, so a delivered or cancelled order is never
 * revived; an order that never left "preparing" is left as it is.
 */
async function returnToPreparing(orderId) {
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: 'out_for_delivery' },
    { $set: { status: 'preparing' }, $push: { statusHistory: { status: 'preparing' } } },
    { returnDocument: 'after' },
  );
  return updated || Order.findById(orderId);
}

module.exports = {
  quote,
  checkout,
  list,
  getById,
  updateStatus,
  cancel,
  markDelivered,
  markOutForDelivery,
  markPreparing,
  returnToPreparing,
  userCanAccessOrder,
};
