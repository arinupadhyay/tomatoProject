import {
  assignRestaurantStaff,
  formatRestaurant,
  listMyRestaurants,
  listRestaurantStaff,
  removeRestaurantStaff,
  submitRestaurantApplication,
  updateRestaurantProfile,
  updateRestaurantStaff,
  updateRestaurantStatus,
  verifyRestaurant,
} from '../services/restaurant.service.js';

export async function createRestaurant(req, res) {
  const result = await submitRestaurantApplication({
    ownerId: req.auth.userId,
    ...req.body,
  });
  res.status(201).json({ status: 'ok', data: result });
}

export async function getMyRestaurants(req, res) {
  const restaurants = await listMyRestaurants(req.auth.userId);
  res.status(200).json({ status: 'ok', data: { restaurants } });
}

export async function getRestaurantById(req, res) {
  res.status(200).json({
    status: 'ok',
    data: {
      restaurant: formatRestaurant(req.restaurant),
      access: req.restaurantAccess,
    },
  });
}

export async function patchRestaurantProfile(req, res) {
  const result = await updateRestaurantProfile(req.restaurant.id, req.body);
  res.status(200).json({ status: 'ok', data: result });
}

export async function patchRestaurantStatus(req, res) {
  const result = await updateRestaurantStatus(req.restaurant, req.body);
  res.status(200).json({ status: 'ok', data: result });
}

export async function adminVerifyRestaurant(req, res) {
  const result = await verifyRestaurant({
    restaurantId: req.validated.params.id,
    adminUserId: req.auth.userId,
    ...req.body,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function getStaff(req, res) {
  const staff = await listRestaurantStaff(req.restaurant.id);
  res.status(200).json({ status: 'ok', data: { staff } });
}

export async function postStaff(req, res) {
  const staff = await assignRestaurantStaff({
    restaurant: req.restaurant,
    invitedByUserId: req.auth.userId,
    actorAccess: req.restaurantAccess,
    ...req.body,
  });
  res.status(201).json({ status: 'ok', data: { staff } });
}

export async function patchStaff(req, res) {
  const staff = await updateRestaurantStaff(
    req.restaurant.id,
    req.validated.params.staffId,
    req.body,
    { actorAccess: req.restaurantAccess, actorUserId: req.auth.userId },
  );
  res.status(200).json({ status: 'ok', data: { staff } });
}

export async function deleteStaff(req, res) {
  await removeRestaurantStaff(req.restaurant.id, req.validated.params.staffId, {
    actorAccess: req.restaurantAccess,
    actorUserId: req.auth.userId,
  });
  res.status(200).json({ status: 'ok', message: 'Staff member removed.' });
}
