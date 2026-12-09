const request = require('supertest');
const app = require('../../src/app');
const Delivery = require('../../src/models/Delivery');
const Medicine = require('../../src/models/Medicine');
const { registerUser, buildCatalogFixture } = require('../helpers/factory');

const address = { street: '45 Wellness Ave', city: 'Mogadishu', lat: 2.0469, lng: 45.3182 };

async function checkoutOrder(customerToken, medicineId) {
  await request(app)
    .post('/api/v1/cart/items')
    .set('Authorization', `Bearer ${customerToken}`)
    .send({ medicineId, quantity: 2 });

  const res = await request(app)
    .post('/api/v1/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .send({ deliveryAddress: address, paymentMethod: 'cod' });
  expect(res.status).toBe(201);
  return res.body.data;
}

function assign(token, deliveryId, riderId) {
  return request(app)
    .patch(`/api/v1/deliveries/${deliveryId}/assign`)
    .set('Authorization', `Bearer ${token}`)
    .send({ riderId });
}

function setStatus(token, deliveryId, status) {
  return request(app)
    .patch(`/api/v1/deliveries/${deliveryId}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status });
}

function getOrder(token, orderId) {
  return request(app).get(`/api/v1/orders/${orderId}`).set('Authorization', `Bearer ${token}`);
}

/** Checkout + assign rider A + take it out for delivery (in_transit, with a live location). */
async function inFlightDelivery() {
  const admin = await registerUser({ role: 'admin' });
  const customer = await registerUser();
  const riderA = await registerUser({ role: 'rider' });
  const riderB = await registerUser({ role: 'rider' });
  const { pharmacist, medicine } = await buildCatalogFixture(admin.accessToken, { stock: 5, price: 10 });
  const { order, delivery } = await checkoutOrder(customer.accessToken, medicine._id);

  expect((await assign(admin.accessToken, delivery._id, riderA.user._id)).status).toBe(200);
  expect((await setStatus(riderA.accessToken, delivery._id, 'picked_up')).status).toBe(200);
  const locationRes = await request(app)
    .patch(`/api/v1/deliveries/${delivery._id}/location`)
    .set('Authorization', `Bearer ${riderA.accessToken}`)
    .send({ lat: 2.03, lng: 45.3 });
  expect(locationRes.status).toBe(200);
  expect(locationRes.body.data.estimatedDeliveryStart).toBeTruthy();
  expect((await setStatus(riderA.accessToken, delivery._id, 'in_transit')).status).toBe(200);

  expect((await getOrder(admin.accessToken, order._id)).body.data.status).toBe('out_for_delivery');

  return { admin, customer, riderA, riderB, pharmacist, medicine, order, delivery };
}

describe('Delivery API: rider cancels an in-flight delivery', () => {
  it('hands the delivery back for a new rider and moves the order back to preparing', async () => {
    const { admin, customer, riderA, order, delivery } = await inFlightDelivery();

    const res = await setStatus(riderA.accessToken, delivery._id, 'cancelled');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('pending');
    expect(res.body.data.rider).toBeNull();
    expect(res.body.data.estimatedDeliveryStart).toBeNull();
    expect(res.body.data.estimatedDeliveryEnd).toBeNull();
    expect(res.body.data.currentLocation.lat).toBeNull();
    expect(res.body.data.statusHistory.map((entry) => entry.status)).toEqual([
      'pending',
      'assigned',
      'picked_up',
      'in_transit',
      'cancelled',
      'pending',
    ]);

    const orderRes = await getOrder(admin.accessToken, order._id);
    expect(orderRes.body.data.status).toBe('preparing');
    expect(orderRes.body.data.statusHistory.at(-1).status).toBe('preparing');

    const notifications = await request(app)
      .get('/api/v1/notifications/me')
      .set('Authorization', `Bearer ${customer.accessToken}`);
    const titles = notifications.body.data.items.map((n) => n.title);
    expect(titles).toContain('Finding a new rider');
    expect(titles).not.toContain('Delivery cancelled');
  });

  it('takes the delivery away from the rider who gave it up', async () => {
    const { riderA, delivery } = await inFlightDelivery();
    await setStatus(riderA.accessToken, delivery._id, 'cancelled');

    const list = await request(app)
      .get('/api/v1/deliveries')
      .set('Authorization', `Bearer ${riderA.accessToken}`);
    expect(list.body.data.items).toHaveLength(0);

    expect((await setStatus(riderA.accessToken, delivery._id, 'assigned')).status).toBe(403);
    const locationRes = await request(app)
      .patch(`/api/v1/deliveries/${delivery._id}/location`)
      .set('Authorization', `Bearer ${riderA.accessToken}`)
      .send({ lat: 2.03, lng: 45.3 });
    expect(locationRes.status).toBe(403);
  });

  it('lets staff assign a new rider who can then complete the delivery and collect COD', async () => {
    const { customer, riderA, riderB, pharmacist, order, delivery } = await inFlightDelivery();
    expect((await setStatus(riderA.accessToken, delivery._id, 'cancelled')).status).toBe(200);

    const reassign = await assign(pharmacist.accessToken, delivery._id, riderB.user._id);
    expect(reassign.status).toBe(200);
    expect(reassign.body.data.status).toBe('assigned');
    expect(reassign.body.data.rider._id).toBe(riderB.user._id);

    for (const status of ['picked_up', 'in_transit', 'delivered']) {
      expect((await setStatus(riderB.accessToken, delivery._id, status)).status).toBe(200);
    }

    const orderRes = await getOrder(customer.accessToken, order._id);
    expect(orderRes.body.data.status).toBe('delivered');
    const paymentRes = await request(app)
      .get(`/api/v1/payments/order/${order._id}`)
      .set('Authorization', `Bearer ${customer.accessToken}`);
    expect(paymentRes.body.data.status).toBe('completed');
  });

  it('lets staff cancel the order afterwards, restocking it and cancelling payment and delivery', async () => {
    const { riderA, pharmacist, medicine, order, delivery } = await inFlightDelivery();
    expect((await Medicine.findById(medicine._id)).stock).toBe(3);

    await setStatus(riderA.accessToken, delivery._id, 'cancelled');

    const cancelRes = await request(app)
      .patch(`/api/v1/orders/${order._id}/cancel`)
      .set('Authorization', `Bearer ${pharmacist.accessToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('cancelled');

    expect((await Medicine.findById(medicine._id)).stock).toBe(5);
    expect((await Delivery.findById(delivery._id)).status).toBe('cancelled');
    const paymentRes = await request(app)
      .get(`/api/v1/payments/order/${order._id}`)
      .set('Authorization', `Bearer ${pharmacist.accessToken}`);
    expect(paymentRes.body.data.status).toBe('cancelled');
  });

  it('keeps a still-preparing order as it is when the rider gives up before pickup', async () => {
    const admin = await registerUser({ role: 'admin' });
    const customer = await registerUser();
    const rider = await registerUser({ role: 'rider' });
    const { medicine } = await buildCatalogFixture(admin.accessToken, { stock: 5, price: 10 });
    const { order, delivery } = await checkoutOrder(customer.accessToken, medicine._id);
    await assign(admin.accessToken, delivery._id, rider.user._id);

    const res = await setStatus(rider.accessToken, delivery._id, 'cancelled');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('pending');

    const orderRes = await getOrder(admin.accessToken, order._id);
    expect(orderRes.body.data.status).toBe('preparing');
    expect(orderRes.body.data.statusHistory.filter((e) => e.status === 'preparing')).toHaveLength(1);
  });

  it('only applies one of two simultaneous cancels', async () => {
    const { admin, riderA, delivery } = await inFlightDelivery();

    const results = await Promise.all([
      setStatus(riderA.accessToken, delivery._id, 'cancelled'),
      setStatus(admin.accessToken, delivery._id, 'cancelled'),
    ]);
    const statuses = results.map((res) => res.status).sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).toBeGreaterThanOrEqual(400);

    const stored = await Delivery.findById(delivery._id);
    expect(stored.statusHistory.filter((e) => e.status === 'cancelled')).toHaveLength(1);
  });

  it('does not let a stale cancel remove a rider assigned in the meantime', async () => {
    const { admin, riderB, delivery } = await inFlightDelivery();
    const deliveryService = require('../../src/services/delivery.service');

    // Simulate the cancel having read the delivery just before the
    // reassignment landed: the first findById returns the stale copy.
    const stale = await Delivery.findById(delivery._id);
    expect((await assign(admin.accessToken, delivery._id, riderB.user._id)).status).toBe(200);
    const spy = jest.spyOn(Delivery, 'findById').mockResolvedValueOnce(stale);
    try {
      await expect(
        deliveryService.updateStatus(delivery._id, 'cancelled', admin.user),
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      spy.mockRestore();
    }

    const stored = await Delivery.findById(delivery._id);
    expect(stored.status).toBe('assigned');
    expect(String(stored.rider)).toBe(riderB.user._id);
  });
});

describe('Delivery API: deliveries without a rider', () => {
  it.each(['assigned', 'cancelled'])(
    'rejects setting a pending delivery to "%s" through the status endpoint',
    async (status) => {
      const admin = await registerUser({ role: 'admin' });
      const customer = await registerUser();
      const { medicine } = await buildCatalogFixture(admin.accessToken, { stock: 5, price: 10 });
      const { delivery } = await checkoutOrder(customer.accessToken, medicine._id);

      const res = await setStatus(admin.accessToken, delivery._id, status);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/no rider yet/);

      const stored = await Delivery.findById(delivery._id);
      expect(stored.status).toBe('pending');
      expect(stored.rider).toBeNull();
    },
  );
});
