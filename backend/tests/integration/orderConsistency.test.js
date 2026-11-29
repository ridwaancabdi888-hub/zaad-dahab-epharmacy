const request = require('supertest');
const app = require('../../src/app');
const Order = require('../../src/models/Order');
const Payment = require('../../src/models/Payment');
const Delivery = require('../../src/models/Delivery');
const Coupon = require('../../src/models/Coupon');
const paymentGateway = require('../../src/services/paymentGateway.service');
const { registerUser, buildCatalogFixture } = require('../helpers/factory');

const address = { street: '45 Wellness Ave', city: 'Mogadishu' };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

async function addToCart(token, medicineId, quantity = 1) {
  return request(app).post('/api/v1/cart/items').set(auth(token)).send({ medicineId, quantity });
}

function checkout(token, body = {}) {
  return request(app)
    .post('/api/v1/orders')
    .set(auth(token))
    .send({ deliveryAddress: address, paymentMethod: 'cod', ...body });
}

async function stockOf(medicineId) {
  const res = await request(app).get(`/api/v1/medicines/${medicineId}`);
  return res.body.data.stock;
}

async function createCoupon(adminToken, body) {
  const res = await request(app).post('/api/v1/coupons').set(auth(adminToken)).send(body);
  if (res.status !== 201) {
    throw new Error(`Failed to create test coupon: ${JSON.stringify(res.body)}`);
  }
  return res.body.data;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Order cancellation consistency', () => {
  it('restocks exactly once when the same order is cancelled twice at the same time', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customer = await registerUser();
    const { pharmacist, medicine } = await buildCatalogFixture(admin.accessToken, {
      stock: 10,
      price: 10,
    });

    await addToCart(customer.accessToken, medicine._id, 3);
    const { order } = (await checkout(customer.accessToken)).body.data;
    expect(await stockOf(medicine._id)).toBe(7);

    const [resA, resB] = await Promise.all([
      request(app).patch(`/api/v1/orders/${order._id}/cancel`).set(auth(customer.accessToken)),
      request(app).patch(`/api/v1/orders/${order._id}/cancel`).set(auth(pharmacist.accessToken)),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([200, 400]);
    expect(await stockOf(medicine._id)).toBe(10);

    const stored = await Order.findById(order._id);
    expect(stored.status).toBe('cancelled');
    expect(stored.statusHistory.filter((h) => h.status === 'cancelled')).toHaveLength(1);
  });

  it('gives a coupon use back when the order that used it is cancelled', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customerA = await registerUser();
    const customerB = await registerUser();
    const { medicine } = await buildCatalogFixture(admin.accessToken, { stock: 10, price: 20 });
    const coupon = await createCoupon(admin.accessToken, {
      code: 'ONCE',
      type: 'fixed',
      value: 5,
      usageLimit: 1,
    });

    await addToCart(customerA.accessToken, medicine._id, 1);
    const first = await checkout(customerA.accessToken, { couponCode: 'ONCE' });
    expect(first.status).toBe(201);
    expect((await Coupon.findById(coupon._id)).usedCount).toBe(1);

    const cancelRes = await request(app)
      .patch(`/api/v1/orders/${first.body.data.order._id}/cancel`)
      .set(auth(customerA.accessToken));
    expect(cancelRes.status).toBe(200);
    expect((await Coupon.findById(coupon._id)).usedCount).toBe(0);

    await addToCart(customerB.accessToken, medicine._id, 1);
    const second = await checkout(customerB.accessToken, { couponCode: 'ONCE' });
    expect(second.status).toBe(201);
    expect(second.body.data.order.discount).toBe(5);
    expect((await Coupon.findById(coupon._id)).usedCount).toBe(1);
  });

  it('rejects a stale status change instead of reviving an order that was cancelled meanwhile', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customer = await registerUser();
    const { pharmacist, medicine } = await buildCatalogFixture(admin.accessToken, {
      stock: 10,
      price: 10,
    });

    await addToCart(customer.accessToken, medicine._id, 2);
    const { order } = (await checkout(customer.accessToken)).body.data;

    // The pharmacist's request reads the order while it is still pending...
    const staleRead = await Order.findById(order._id);
    // ...and the customer cancels before the pharmacist's write lands.
    const cancelRes = await request(app)
      .patch(`/api/v1/orders/${order._id}/cancel`)
      .set(auth(customer.accessToken));
    expect(cancelRes.status).toBe(200);

    jest.spyOn(Order, 'findById').mockResolvedValueOnce(staleRead);
    const confirmRes = await request(app)
      .patch(`/api/v1/orders/${order._id}/status`)
      .set(auth(pharmacist.accessToken))
      .send({ status: 'confirmed' });

    expect(confirmRes.status).toBe(409);
    const stored = await Order.findById(order._id);
    expect(stored.status).toBe('cancelled');
    expect(await stockOf(medicine._id)).toBe(10);
  });
});

describe('Checkout consistency', () => {
  it('lets only one of two concurrent checkouts use the last coupon use, and restocks the loser', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customerA = await registerUser();
    const customerB = await registerUser();
    const { medicine } = await buildCatalogFixture(admin.accessToken, { stock: 10, price: 20 });
    const coupon = await createCoupon(admin.accessToken, {
      code: 'LASTONE',
      type: 'fixed',
      value: 5,
      usageLimit: 1,
    });

    await addToCart(customerA.accessToken, medicine._id, 1);
    await addToCart(customerB.accessToken, medicine._id, 1);

    const [resA, resB] = await Promise.all([
      checkout(customerA.accessToken, { couponCode: 'LASTONE' }),
      checkout(customerB.accessToken, { couponCode: 'LASTONE' }),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([201, 400]);
    const loser = resA.status === 400 ? resA : resB;
    expect(loser.body.message).toMatch(/usage limit/i);

    expect((await Coupon.findById(coupon._id)).usedCount).toBe(1);
    expect(await Order.countDocuments()).toBe(1);
    // Only the winning order's unit is gone; the loser's unit went back on the shelf.
    expect(await stockOf(medicine._id)).toBe(9);

    const loserToken = loser === resA ? customerA.accessToken : customerB.accessToken;
    const cartRes = await request(app).get('/api/v1/cart').set(auth(loserToken));
    expect(cartRes.body.data.items).toHaveLength(1);
  });

  it('rolls back stock, coupon use and the half-created order when checkout fails part-way', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customer = await registerUser();
    const { medicine } = await buildCatalogFixture(admin.accessToken, { stock: 5, price: 20 });
    const coupon = await createCoupon(admin.accessToken, {
      code: 'ROLLBACK',
      type: 'fixed',
      value: 5,
      usageLimit: 3,
    });

    await addToCart(customer.accessToken, medicine._id, 2);

    jest.spyOn(paymentGateway, 'getGateway').mockReturnValue({
      providerName: 'zaad',
      initiate: async () => {
        throw new Error('gateway unavailable');
      },
    });

    const res = await checkout(customer.accessToken, {
      paymentMethod: 'zaad',
      payerPhone: '+252634000000',
      couponCode: 'ROLLBACK',
    });

    expect(res.status).toBe(500);
    expect(await stockOf(medicine._id)).toBe(5);
    expect((await Coupon.findById(coupon._id)).usedCount).toBe(0);
    expect(await Order.countDocuments()).toBe(0);
    expect(await Payment.countDocuments()).toBe(0);
    expect(await Delivery.countDocuments()).toBe(0);

    const cartRes = await request(app).get('/api/v1/cart').set(auth(customer.accessToken));
    expect(cartRes.body.data.items).toHaveLength(1);

    // Once the gateway works again the same cart checks out normally.
    jest.restoreAllMocks();
    const retry = await checkout(customer.accessToken, {
      paymentMethod: 'zaad',
      payerPhone: '+252634000000',
      couponCode: 'ROLLBACK',
    });
    expect(retry.status).toBe(201);
    expect(await stockOf(medicine._id)).toBe(3);
    expect((await Coupon.findById(coupon._id)).usedCount).toBe(1);
  });
});
