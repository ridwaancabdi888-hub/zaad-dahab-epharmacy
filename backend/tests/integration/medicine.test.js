const request = require('supertest');
const app = require('../../src/app');
const {
  registerUser,
  createPharmacy,
  createCategory,
  createMedicine,
} = require('../helpers/factory');

describe('Medicine API', () => {
  it('requires a registered pharmacy before a pharmacist can list medicines', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    const category = await createCategory(admin.accessToken);

    const res = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${pharmacist.accessToken}`)
      .send({ name: 'Test Med', category: category._id, unit: '10 tabs', price: 5, stock: 10 });

    expect(res.status).toBe(403);
  });

  it('creates a medicine under the pharmacist own pharmacy automatically', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    const pharmacy = await createPharmacy(pharmacist.accessToken);
    const category = await createCategory(admin.accessToken);

    const medicine = await createMedicine(pharmacist.accessToken, category._id);
    expect(medicine.pharmacy).toBe(pharmacy._id);
  });

  it('lists medicines with category/pharmacy/price filters and pagination', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacist.accessToken);
    const category = await createCategory(admin.accessToken);

    await createMedicine(pharmacist.accessToken, category._id, { name: 'Cheap Item', price: 5 });
    await createMedicine(pharmacist.accessToken, category._id, { name: 'Pricey Item', price: 100 });

    const res = await request(app).get(`/api/v1/medicines?category=${category._id}&maxPrice=10`);

    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0].name).toBe('Cheap Item');
    expect(res.body.data.meta.total).toBe(1);
  });

  it('forbids a non-owner pharmacist from updating or deleting a medicine', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacistA = await registerUser({ role: 'pharmacist' });
    const pharmacistB = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacistA.accessToken);
    await createPharmacy(pharmacistB.accessToken);
    const category = await createCategory(admin.accessToken);
    const medicine = await createMedicine(pharmacistA.accessToken, category._id);

    const updateRes = await request(app)
      .patch(`/api/v1/medicines/${medicine._id}`)
      .set('Authorization', `Bearer ${pharmacistB.accessToken}`)
      .send({ price: 1 });
    expect(updateRes.status).toBe(403);

    const deleteRes = await request(app)
      .delete(`/api/v1/medicines/${medicine._id}`)
      .set('Authorization', `Bearer ${pharmacistB.accessToken}`);
    expect(deleteRes.status).toBe(403);
  });

  it('allows the owning pharmacist to update stock and price', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacist.accessToken);
    const category = await createCategory(admin.accessToken);
    const medicine = await createMedicine(pharmacist.accessToken, category._id, { stock: 10 });

    const res = await request(app)
      .patch(`/api/v1/medicines/${medicine._id}`)
      .set('Authorization', `Bearer ${pharmacist.accessToken}`)
      .send({ stock: 3, price: 15.5 });

    expect(res.status).toBe(200);
    expect(res.body.data.stock).toBe(3);
    expect(res.body.data.price).toBe(15.5);
  });

  it('rejects a discount price that is not lower than the regular price', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacist.accessToken);
    const category = await createCategory(admin.accessToken);

    const res = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${pharmacist.accessToken}`)
      .send({
        name: 'Bad Discount',
        category: category._id,
        unit: '1 unit',
        price: 10,
        discountPrice: 20,
        stock: 5,
      });

    expect(res.status).toBe(400);
  });

  it('does not let a pharmacist move a medicine into another pharmacy', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacistA = await registerUser({ role: 'pharmacist' });
    const pharmacistB = await registerUser({ role: 'pharmacist' });
    const pharmacyA = await createPharmacy(pharmacistA.accessToken);
    const pharmacyB = await createPharmacy(pharmacistB.accessToken);
    const category = await createCategory(admin.accessToken);
    const medicine = await createMedicine(pharmacistA.accessToken, category._id);

    const res = await request(app)
      .patch(`/api/v1/medicines/${medicine._id}`)
      .set('Authorization', `Bearer ${pharmacistA.accessToken}`)
      .send({ pharmacy: pharmacyB._id, stock: 7 });

    expect(res.status).toBe(200);
    expect(res.body.data.pharmacy).toBe(pharmacyA._id);
    expect(res.body.data.stock).toBe(7);
  });

  it('lets an admin move a medicine, but only to a pharmacy that exists', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacistA = await registerUser({ role: 'pharmacist' });
    const pharmacistB = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacistA.accessToken);
    const pharmacyB = await createPharmacy(pharmacistB.accessToken);
    const category = await createCategory(admin.accessToken);
    const medicine = await createMedicine(pharmacistA.accessToken, category._id);
    const move = (pharmacy) =>
      request(app)
        .patch(`/api/v1/medicines/${medicine._id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ pharmacy });

    const moved = await move(pharmacyB._id);
    expect(moved.status).toBe(200);
    expect(moved.body.data.pharmacy).toBe(pharmacyB._id);

    expect((await move('64b000000000000000000000')).status).toBe(400);
    expect((await move('not-an-id')).status).toBe(400);
  });

  it('still sets and clears the discount price and other optional fields on update', async () => {
    const admin = await registerUser({ role: 'admin' });
    const pharmacist = await registerUser({ role: 'pharmacist' });
    await createPharmacy(pharmacist.accessToken);
    const category = await createCategory(admin.accessToken);
    const medicine = await createMedicine(pharmacist.accessToken, category._id, { price: 10 });
    const patch = (body) =>
      request(app)
        .patch(`/api/v1/medicines/${medicine._id}`)
        .set('Authorization', `Bearer ${pharmacist.accessToken}`)
        .send(body);

    const discounted = await patch({ discountPrice: 8, description: 'On offer' });
    expect(discounted.body.data.discountPrice).toBe(8);
    expect(discounted.body.data.description).toBe('On offer');

    const cleared = await patch({ discountPrice: null, description: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.discountPrice).toBeNull();
    expect(cleared.body.data.description).toBe('');
  });
});
