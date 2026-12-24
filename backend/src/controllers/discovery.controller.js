import {
  discoverPublicRestaurants,
  getPublicMenuItem,
  getPublicRestaurantDetails,
  getPublicRestaurantMenu,
} from '../services/discovery.service.js';

export async function listPublicRestaurants(req, res) {
  const result = await discoverPublicRestaurants(req.validated.query);
  res.status(200).json({ status: 'ok', data: result });
}

export async function getPublicRestaurant(req, res) {
  const restaurant = await getPublicRestaurantDetails(req.validated.params.slugOrId);
  res.status(200).json({ status: 'ok', data: { restaurant } });
}

export async function getPublicMenu(req, res) {
  const menu = await getPublicRestaurantMenu(
    req.validated.params.slugOrId,
    req.validated.query,
  );
  res.status(200).json({ status: 'ok', data: menu });
}

export async function getPublicItem(req, res) {
  const result = await getPublicMenuItem(
    req.validated.params.slugOrId,
    req.validated.params.itemId,
  );
  res.status(200).json({ status: 'ok', data: result });
}
