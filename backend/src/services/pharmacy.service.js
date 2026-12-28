const Pharmacy = require('../models/Pharmacy');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const escapeRegExp = require('../utils/escapeRegExp');
const pickFields = require('../utils/pickFields');

const OWNER_FIELDS = [
  'name',
  'description',
  'email',
  'phone',
  'licenseNumber',
  'logo',
  'coverImage',
  'address',
  'operatingHours',
];
const ADMIN_FIELDS = [...OWNER_FIELDS, 'owner', 'isVerified', 'isActive'];

/**
 * Admin-only fields sent by a pharmacist are dropped silently (as
 * documented in openapi.yaml), on create as well as on update — otherwise
 * a pharmacist could register an already "verified" pharmacy and skip the
 * admin review. Ratings are never writable through this API.
 */
function writableFields(payload, actingUser) {
  return pickFields(payload, actingUser.role === 'admin' ? ADMIN_FIELDS : OWNER_FIELDS);
}

async function create(payload, actingUser) {
  const ownerId = actingUser.role === 'admin' && payload.owner ? payload.owner : actingUser._id;

  const existing = await Pharmacy.findOne({ owner: ownerId });
  if (existing && actingUser.role !== 'admin') {
    throw ApiError.conflict('This account already manages a pharmacy');
  }

  const pharmacy = await Pharmacy.create({
    ...writableFields(payload, actingUser),
    owner: ownerId,
  });

  if (actingUser.role === 'pharmacist' && String(actingUser._id) === String(ownerId)) {
    actingUser.pharmacy = pharmacy._id;
    await actingUser.save();
  } else {
    await User.findByIdAndUpdate(ownerId, { pharmacy: pharmacy._id });
  }

  return pharmacy;
}

async function list({ includeAll = false, city } = {}) {
  const filter = {};
  if (!includeAll) {
    filter.isVerified = true;
    filter.isActive = true;
  }
  if (city) {
    filter['address.city'] = new RegExp(`^${escapeRegExp(city)}$`, 'i');
  }
  return Pharmacy.find(filter).sort({ ratingAverage: -1, name: 1 });
}

async function getById(id) {
  const pharmacy = await Pharmacy.findById(id);
  if (!pharmacy) {
    throw ApiError.notFound('Pharmacy not found');
  }
  return pharmacy;
}

function assertCanManage(pharmacy, actingUser) {
  const isOwner = String(pharmacy.owner) === String(actingUser._id);
  if (!isOwner && actingUser.role !== 'admin') {
    throw ApiError.forbidden('You do not have permission to manage this pharmacy');
  }
}

async function update(id, payload, actingUser) {
  const pharmacy = await getById(id);
  assertCanManage(pharmacy, actingUser);

  Object.assign(pharmacy, writableFields(payload, actingUser));
  await pharmacy.save();
  return pharmacy;
}

async function setVerification(id, isVerified) {
  const pharmacy = await getById(id);
  pharmacy.isVerified = isVerified;
  await pharmacy.save();
  return pharmacy;
}

async function remove(id) {
  const pharmacy = await getById(id);
  await User.updateMany({ pharmacy: pharmacy._id }, { pharmacy: null });
  await pharmacy.deleteOne();
}

module.exports = { create, list, getById, update, setVerification, remove, assertCanManage };
