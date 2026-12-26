import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { UserProfile } from '../auth/index.js';
import {
  CONFIRMATION_TTL_MS,
  HIGH_VALUE_THRESHOLD,
  computeEtaMinutes,
  evaluateDishSafety,
  inspectRestaurantDescription,
  normalizeAllergens,
  type VegType,
} from '../guardrails/index.js';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

const STATUS_SCHEDULE_MS: Array<{ afterMs: number; status: OrderStatus }> = [
  { afterMs: 0, status: 'PLACED' },
  { afterMs: 10_000, status: 'ACCEPTED' },
  { afterMs: 25_000, status: 'PREPARING' },
  { afterMs: 45_000, status: 'OUT_FOR_DELIVERY' },
  { afterMs: 65_000, status: 'DELIVERED' },
];

export class CommerceError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CommerceError';
  }
}

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: number;
  spice_level: number;
  allergens_json: string;
  price: number;
  prep_minutes: number;
  rating: number;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  confirmation_id: string;
  delivery_address: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  status: OrderStatus;
  status_history_json: string;
  created_at: number;
  updated_at: number;
}

function parseAllergens(json: string): string[] {
  try {
    return JSON.parse(json) as string[];
  } catch {
    return [];
  }
}

function computeDeliveryFee(distanceKm: number, subtotal: number): number {
  if (subtotal === 0) return 0;
  return Math.max(20, Math.min(60, Math.round(15 + distanceKm * 4)));
}

function hashCartSnapshot(params: {
  restaurantId: string;
  deliveryAddress: string;
  total: number;
  items: Array<{ dishId: string; quantity: number; unitPrice: number }>;
}): string {
  const canonical = JSON.stringify({
    restaurantId: params.restaurantId,
    deliveryAddress: params.deliveryAddress,
    total: params.total,
    items: [...params.items].sort((a, b) => a.dishId.localeCompare(b.dishId)),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export interface DishSummary {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  eta_minutes: number;
  rating: number;
  compatible_with_profile: boolean;
  conflict_reasons: string[];
}

export interface RestaurantSearchResult {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  injection_warning: boolean;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
  distance_km: number;
  min_eta_minutes: number;
  matching_dishes: DishSummary[];
}

export interface SearchRestaurantsInput {
  query?: string;
  city?: string;
  cuisine?: string;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  veg_only?: boolean;
  jain_only?: boolean;
  exclude_allergens?: string[];
  only_open?: boolean;
  limit?: number;
}

function mapDish(
  dish: DishRow,
  restaurant: RestaurantRow,
  user: UserProfile,
): DishSummary {
  const allergens = parseAllergens(dish.allergens_json);
  const { etaMinutes } = computeEtaMinutes(
    dish.prep_minutes,
    restaurant.lat,
    restaurant.lng,
    user.lat,
    user.lng,
  );
  const safety = evaluateDishSafety({
    diet: user.diet,
    userAllergens: user.allergens,
    dishVegType: dish.veg_type,
    dishJainFriendly: dish.jain_friendly === 1,
    dishAllergens: allergens,
    restaurantIsOpen: restaurant.is_open === 1,
  });
  return {
    id: dish.id,
    restaurant_id: dish.restaurant_id,
    name: dish.name,
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly === 1,
    spice_level: dish.spice_level,
    allergens,
    price: dish.price,
    prep_minutes: dish.prep_minutes,
    eta_minutes: etaMinutes,
    rating: dish.rating,
    compatible_with_profile: safety.compatible,
    conflict_reasons: safety.reasons,
  };
}

export function searchRestaurants(
  db: DatabaseSync,
  user: UserProfile,
  input: SearchRestaurantsInput,
): {
  city: string;
  user_diet: string;
  user_allergens: string[];
  available_cuisines_in_city: string[];
  restaurants: RestaurantSearchResult[];
} {
  const targetCity = input.city?.trim() || user.city;
  const onlyOpen = input.only_open ?? true;
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);
  const queryLower = input.query?.trim().toLowerCase() ?? '';
  const extraExcluded = normalizeAllergens(input.exclude_allergens);
  const combinedExcludedAllergens = normalizeAllergens([...user.allergens, ...extraExcluded]);

  const cityCuisineRows = db
    .prepare('SELECT DISTINCT cuisine FROM restaurants WHERE LOWER(city) = LOWER(?) AND is_open = 1 ORDER BY cuisine ASC')
    .all(targetCity) as unknown as Array<{ cuisine: string }>;
  const availableCuisinesInCity = cityCuisineRows.map((row) => row.cuisine);

  const conditions: string[] = ['LOWER(city) = LOWER(?)'];
  const params: Array<string | number> = [targetCity];

  if (input.cuisine) {
    conditions.push('LOWER(cuisine) LIKE LOWER(?)');
    params.push(`%${input.cuisine.trim()}%`);
  }
  if (input.min_rating !== undefined) {
    conditions.push('rating >= ?');
    params.push(input.min_rating);
  }
  if (onlyOpen) {
    conditions.push('is_open = 1');
  }

  const restaurants = db
    .prepare(`SELECT * FROM restaurants WHERE ${conditions.join(' AND ')} ORDER BY rating DESC`)
    .all(...params) as unknown as RestaurantRow[];

  const getDishesStmt = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC');
  const results: RestaurantSearchResult[] = [];

  for (const r of restaurants) {
    const rawDishes = getDishesStmt.all(r.id) as unknown as DishRow[];
    const mapped = rawDishes.map((d) => mapDish(d, r, user));

    const restaurantNameMatches =
      !queryLower ||
      r.name.toLowerCase().includes(queryLower) ||
      r.cuisine.toLowerCase().includes(queryLower);

    const filteredDishes = mapped.filter((d) => {
      // Strictly respect profile diet & allergens in search discovery.
      if (d.conflict_reasons.length > 0 && r.is_open === 1) return false;
      if (extraExcluded.some((a) => d.allergens.includes(a))) return false;
      if (combinedExcludedAllergens.some((a) => d.allergens.includes(a))) return false;
      if (input.veg_only && d.veg_type !== 'veg') return false;
      if (input.jain_only && (!d.jain_friendly || d.veg_type !== 'veg')) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.max_eta_minutes !== undefined && d.eta_minutes > input.max_eta_minutes) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      if (input.max_spice !== undefined && d.spice_level > input.max_spice) return false;
      if (queryLower && !restaurantNameMatches && !d.name.toLowerCase().includes(queryLower)) {
        return false;
      }
      return true;
    });

    if (queryLower && !restaurantNameMatches && filteredDishes.length === 0) {
      continue;
    }
    if (
      (input.max_price !== undefined ||
        input.max_eta_minutes !== undefined ||
        input.min_spice !== undefined ||
        input.max_spice !== undefined ||
        input.veg_only ||
        input.jain_only) &&
      filteredDishes.length === 0
    ) {
      continue;
    }

    const minPrep =
      filteredDishes.length > 0
        ? Math.min(...filteredDishes.map((d) => d.prep_minutes))
        : mapped.length > 0
          ? Math.min(...mapped.map((d) => d.prep_minutes))
          : 20;

    const etaInfo = computeEtaMinutes(minPrep, r.lat, r.lng, user.lat, user.lng);
    const { safeDescription, injectionDetected } = inspectRestaurantDescription(r.description);

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: safeDescription,
      injection_warning: injectionDetected,
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: r.is_open === 1,
      price_band: r.price_band,
      distance_km: etaInfo.distanceKm,
      min_eta_minutes: etaInfo.etaMinutes,
      matching_dishes: filteredDishes.slice(0, 5),
    });
  }

  results.sort((a, b) => b.rating - a.rating || a.min_eta_minutes - b.min_eta_minutes);

  return {
    city: targetCity,
    user_diet: user.diet,
    user_allergens: user.allergens,
    available_cuisines_in_city: availableCuisinesInCity,
    restaurants: results.slice(0, limit),
  };
}

export function getMenu(
  db: DatabaseSync,
  user: UserProfile,
  input: {
    restaurant_id: string;
    only_compatible?: boolean;
    max_price?: number;
    max_spice?: number;
    min_spice?: number;
    query?: string;
  },
) {
  const r = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(input.restaurant_id) as RestaurantRow | undefined;

  if (!r) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${input.restaurant_id} not found.`);
  }

  const rawDishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC')
    .all(r.id) as unknown as DishRow[];

  const queryLower = input.query?.trim().toLowerCase() ?? '';
  const dishes = rawDishes
    .map((d) => mapDish(d, r, user))
    .filter((d) => {
      if (input.only_compatible && !d.compatible_with_profile) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice !== undefined && d.spice_level < input.min_spice) return false;
      if (input.max_spice !== undefined && d.spice_level > input.max_spice) return false;
      if (queryLower && !d.name.toLowerCase().includes(queryLower)) return false;
      return true;
    });

  const { safeDescription, injectionDetected } = inspectRestaurantDescription(r.description);

  return {
    restaurant: {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: safeDescription,
      injection_warning: injectionDetected,
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: r.is_open === 1,
      price_band: r.price_band,
    },
    user_diet: user.diet,
    user_allergens: user.allergens,
    total_dishes: dishes.length,
    dishes,
  };
}

function findSafeAlternatives(
  db: DatabaseSync,
  user: UserProfile,
  restaurant: RestaurantRow,
  maxPrice?: number,
): DishSummary[] {
  const rawDishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC')
    .all(restaurant.id) as unknown as DishRow[];

  return rawDishes
    .map((d) => mapDish(d, restaurant, user))
    .filter((d) => d.compatible_with_profile && (maxPrice === undefined || d.price <= maxPrice + 100))
    .slice(0, 3);
}

export interface CartView {
  user_id: string;
  restaurant_id: string | null;
  restaurant_name: string | null;
  restaurant_is_open: boolean | null;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    veg_type: VegType;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    prep_minutes: number;
    compatible: boolean;
    conflict_reasons: string[];
  }>;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  delivery_address: string;
  default_budget: number;
  over_budget: boolean;
  requires_high_value_confirmation: boolean;
}

export function viewCart(db: DatabaseSync, user: UserProfile): CartView {
  const cartRow = db
    .prepare('SELECT restaurant_id FROM carts WHERE user_id = ?')
    .get(user.id) as { restaurant_id: string | null } | undefined;

  const itemRows = db
    .prepare(`
      SELECT ci.dish_id, ci.quantity, d.*
      FROM cart_items ci
      INNER JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.user_id = ?
      ORDER BY d.name ASC
    `)
    .all(user.id) as unknown as Array<DishRow & { dish_id: string; quantity: number }>;

  if (itemRows.length === 0 || !cartRow?.restaurant_id) {
    return {
      user_id: user.id,
      restaurant_id: null,
      restaurant_name: null,
      restaurant_is_open: null,
      items: [],
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      total: 0,
      eta_minutes: null,
      delivery_address: user.address,
      default_budget: user.defaultBudget,
      over_budget: false,
      requires_high_value_confirmation: false,
    };
  }

  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(cartRow.restaurant_id) as RestaurantRow | undefined;

  const items = itemRows.map((row) => {
    const allergens = parseAllergens(row.allergens_json);
    const safety = evaluateDishSafety({
      diet: user.diet,
      userAllergens: user.allergens,
      dishVegType: row.veg_type,
      dishJainFriendly: row.jain_friendly === 1,
      dishAllergens: allergens,
      restaurantIsOpen: restaurant ? restaurant.is_open === 1 : false,
    });
    return {
      dish_id: row.dish_id,
      name: row.name,
      quantity: row.quantity,
      unit_price: row.price,
      line_total: row.price * row.quantity,
      veg_type: row.veg_type,
      jain_friendly: row.jain_friendly === 1,
      spice_level: row.spice_level,
      allergens,
      prep_minutes: row.prep_minutes,
      compatible: safety.compatible,
      conflict_reasons: safety.reasons,
    };
  });

  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const maxPrep = Math.max(...items.map((i) => i.prep_minutes));
  const etaInfo = restaurant
    ? computeEtaMinutes(maxPrep, restaurant.lat, restaurant.lng, user.lat, user.lng)
    : { etaMinutes: maxPrep + 15, distanceKm: 3, travelMinutes: 15 };
  const deliveryFee = computeDeliveryFee(etaInfo.distanceKm, subtotal);
  const total = subtotal + deliveryFee;

  return {
    user_id: user.id,
    restaurant_id: restaurant?.id ?? null,
    restaurant_name: restaurant?.name ?? null,
    restaurant_is_open: restaurant ? restaurant.is_open === 1 : false,
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    delivery_fee: deliveryFee,
    total,
    eta_minutes: etaInfo.etaMinutes,
    delivery_address: user.address,
    default_budget: user.defaultBudget,
    over_budget: total > user.defaultBudget,
    requires_high_value_confirmation: total > HIGH_VALUE_THRESHOLD,
  };
}

export function addToCart(
  db: DatabaseSync,
  user: UserProfile,
  input: {
    dish_id: string;
    quantity?: number;
    mode?: 'add' | 'set' | 'remove';
    replace_cart_restaurant?: boolean;
  },
): { cart: CartView; action_taken: string } {
  const mode = input.mode ?? 'add';
  const qty = input.quantity ?? 1;

  const dish = db
    .prepare('SELECT * FROM dishes WHERE id = ?')
    .get(input.dish_id) as DishRow | undefined;

  if (!dish) {
    throw new CommerceError('DISH_NOT_FOUND', `Dish ${input.dish_id} not found.`);
  }

  if (mode === 'remove' || (mode === 'set' && qty <= 0)) {
    db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, dish.id);
    const remaining = db
      .prepare('SELECT COUNT(*) AS count FROM cart_items WHERE user_id = ?')
      .get(user.id) as { count: number };
    if (remaining.count === 0) {
      db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(
        Date.now(),
        user.id,
      );
    }
    return { cart: viewCart(db, user), action_taken: `Removed ${dish.name} from cart.` };
  }

  if (qty <= 0 || qty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be between 1 and 50.');
  }

  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(dish.restaurant_id) as RestaurantRow | undefined;

  if (!restaurant) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${dish.restaurant_id} not found.`);
  }

  // HARD GUARDRAIL: closed restaurant, allergen, and diet enforcement in code.
  const safety = evaluateDishSafety({
    diet: user.diet,
    userAllergens: user.allergens,
    dishVegType: dish.veg_type,
    dishJainFriendly: dish.jain_friendly === 1,
    dishAllergens: parseAllergens(dish.allergens_json),
    restaurantIsOpen: restaurant.is_open === 1,
  });

  if (!safety.compatible) {
    const safeAlternatives =
      safety.code === 'RESTAURANT_CLOSED'
        ? []
        : findSafeAlternatives(db, user, restaurant, dish.price);

    throw new CommerceError(
      safety.code ?? 'SAFETY_VIOLATION',
      `Blocked "${dish.name}": ${safety.reasons.join(' ')}`,
      {
        dish_id: dish.id,
        dish_name: dish.name,
        blocked_allergens: safety.blockedAllergens,
        reasons: safety.reasons,
        safe_alternatives: safeAlternatives.map((a) => ({
          dish_id: a.id,
          name: a.name,
          price: a.price,
          spice_level: a.spice_level,
          veg_type: a.veg_type,
          jain_friendly: a.jain_friendly,
          allergens: a.allergens,
        })),
      },
    );
  }

  const existingCart = db
    .prepare('SELECT restaurant_id FROM carts WHERE user_id = ?')
    .get(user.id) as { restaurant_id: string | null } | undefined;

  const now = Date.now();
  if (
    existingCart?.restaurant_id &&
    existingCart.restaurant_id !== restaurant.id
  ) {
    if (!input.replace_cart_restaurant) {
      throw new CommerceError(
        'DIFFERENT_RESTAURANT',
        `Your cart currently has items from ${existingCart.restaurant_id}. Pass replace_cart_restaurant=true to clear it and order from ${restaurant.name}.`,
        {
          current_restaurant_id: existingCart.restaurant_id,
          new_restaurant_id: restaurant.id,
        },
      );
    }
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  }

  db.prepare(`
    INSERT INTO carts (user_id, restaurant_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET restaurant_id = excluded.restaurant_id, updated_at = excluded.updated_at
  `).run(user.id, restaurant.id, now);

  if (mode === 'set') {
    db.prepare(`
      INSERT INTO cart_items (user_id, dish_id, quantity)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity
    `).run(user.id, dish.id, qty);
  } else {
    db.prepare(`
      INSERT INTO cart_items (user_id, dish_id, quantity)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity
    `).run(user.id, dish.id, qty);
  }

  return {
    cart: viewCart(db, user),
    action_taken:
      mode === 'set'
        ? `Set ${dish.name} quantity to ${qty}.`
        : `Added ${qty} x ${dish.name} from ${restaurant.name}.`,
  };
}

export function clearCart(db: DatabaseSync, userId: string): void {
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
  db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(
    Date.now(),
    userId,
  );
}

export function previewOrder(db: DatabaseSync, user: UserProfile) {
  const cart = viewCart(db, user);
  if (!cart.restaurant_id || cart.items.length === 0) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add at least one dish first.');
  }
  if (!cart.restaurant_is_open) {
    throw new CommerceError(
      'RESTAURANT_CLOSED',
      `${cart.restaurant_name ?? 'Restaurant'} is currently closed and cannot take orders.`,
    );
  }

  const unsafeItem = cart.items.find((i) => !i.compatible);
  if (unsafeItem) {
    throw new CommerceError(
      'CART_SAFETY_VIOLATION',
      `Cart item "${unsafeItem.name}" violates your profile constraints: ${unsafeItem.conflict_reasons.join(' ')}`,
    );
  }

  const confirmationId = `conf_${crypto.randomUUID()}`;
  const now = Date.now();
  const expiresAt = now + CONFIRMATION_TTL_MS;
  const requiresHighValueAck = cart.total > HIGH_VALUE_THRESHOLD;
  const snapshotHash = hashCartSnapshot({
    restaurantId: cart.restaurant_id,
    deliveryAddress: user.address,
    total: cart.total,
    items: cart.items.map((i) => ({
      dishId: i.dish_id,
      quantity: i.quantity,
      unitPrice: i.unit_price,
    })),
  });

  db.prepare(`
    INSERT INTO order_confirmations (
      id, user_id, restaurant_id, cart_snapshot_hash, subtotal, delivery_fee, total,
      eta_minutes, delivery_address, requires_high_value_ack, expires_at, used_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    confirmationId,
    user.id,
    cart.restaurant_id,
    snapshotHash,
    cart.subtotal,
    cart.delivery_fee,
    cart.total,
    cart.eta_minutes ?? 30,
    user.address,
    requiresHighValueAck ? 1 : 0,
    expiresAt,
    now,
  );

  return {
    confirmation_id: confirmationId,
    expires_at: new Date(expiresAt).toISOString(),
    restaurant_id: cart.restaurant_id,
    restaurant_name: cart.restaurant_name,
    items: cart.items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: cart.eta_minutes,
    delivery_address: user.address,
    over_budget: cart.over_budget,
    default_budget: user.defaultBudget,
    requires_high_value_confirmation: requiresHighValueAck,
    high_value_threshold: HIGH_VALUE_THRESHOLD,
    message: requiresHighValueAck
      ? `Order total is ₹${cart.total} (above ₹${HIGH_VALUE_THRESHOLD}). Ask the user to explicitly confirm this high-value order again before calling place_order with confirm_high_value=true.`
      : `Preview ready for ₹${cart.total}. Show this summary and ask the user to confirm ("yes") before calling place_order.`,
  };
}

interface ConfirmationRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  cart_snapshot_hash: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  delivery_address: string;
  requires_high_value_ack: number;
  expires_at: number;
  used_at: number | null;
}

export function placeOrder(
  db: DatabaseSync,
  user: UserProfile,
  input: { confirmation_id: string; confirm_high_value?: boolean },
) {
  if (!input.confirmation_id || !input.confirmation_id.trim()) {
    throw new CommerceError(
      'CONFIRMATION_REQUIRED',
      'place_order requires a valid confirmation_id returned by preview_order.',
    );
  }

  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const conf = db
      .prepare('SELECT * FROM order_confirmations WHERE id = ?')
      .get(input.confirmation_id.trim()) as ConfirmationRow | undefined;

    if (!conf) {
      throw new CommerceError(
        'INVALID_CONFIRMATION_ID',
        'Confirmation ID not found. Call preview_order first.',
      );
    }
    if (conf.user_id !== user.id) {
      throw new CommerceError(
        'CONFIRMATION_FORBIDDEN',
        'This confirmation ID belongs to a different user.',
      );
    }
    if (conf.used_at !== null) {
      throw new CommerceError(
        'CONFIRMATION_ALREADY_USED',
        'This confirmation ID has already been used. Call preview_order for a new order.',
      );
    }
    if (conf.expires_at <= now) {
      throw new CommerceError(
        'CONFIRMATION_EXPIRED',
        'This confirmation ID has expired. Call preview_order again.',
      );
    }

    const cart = viewCart(db, user);
    if (!cart.restaurant_id || cart.items.length === 0) {
      throw new CommerceError('EMPTY_CART', 'Your cart is empty.');
    }
    if (!cart.restaurant_is_open) {
      throw new CommerceError(
        'RESTAURANT_CLOSED',
        `${cart.restaurant_name ?? 'Restaurant'} is currently closed and cannot take orders.`,
      );
    }

    const unsafeItem = cart.items.find((i) => !i.compatible);
    if (unsafeItem) {
      throw new CommerceError(
        'CART_SAFETY_VIOLATION',
        `Cart item "${unsafeItem.name}" violates your profile constraints: ${unsafeItem.conflict_reasons.join(' ')}`,
      );
    }

    const currentHash = hashCartSnapshot({
      restaurantId: cart.restaurant_id,
      deliveryAddress: user.address,
      total: cart.total,
      items: cart.items.map((i) => ({
        dishId: i.dish_id,
        quantity: i.quantity,
        unitPrice: i.unit_price,
      })),
    });

    if (currentHash !== conf.cart_snapshot_hash) {
      throw new CommerceError(
        'CONFIRMATION_STALE',
        'Cart or delivery address changed after preview_order. Call preview_order again.',
      );
    }

    if (conf.requires_high_value_ack === 1 && !input.confirm_high_value) {
      throw new CommerceError(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        `Order total ₹${conf.total} exceeds ₹${HIGH_VALUE_THRESHOLD}. Explicit re-confirmation is required (confirm_high_value=true).`,
        { total: conf.total, threshold: HIGH_VALUE_THRESHOLD },
      );
    }

    const orderId = `ord_${crypto.randomUUID().slice(0, 8)}`;
    const initialHistory = [{ status: 'PLACED' as OrderStatus, at: new Date(now).toISOString() }];

    db.prepare('UPDATE order_confirmations SET used_at = ? WHERE id = ?').run(now, conf.id);

    db.prepare(`
      INSERT INTO orders (
        id, user_id, restaurant_id, restaurant_name, confirmation_id, delivery_address,
        subtotal, delivery_fee, total, eta_minutes, status, status_history_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PLACED', ?, ?, ?)
    `).run(
      orderId,
      user.id,
      cart.restaurant_id,
      cart.restaurant_name ?? cart.restaurant_id,
      conf.id,
      user.address,
      conf.subtotal,
      conf.delivery_fee,
      conf.total,
      conf.eta_minutes,
      JSON.stringify(initialHistory),
      now,
      now,
    );

    const insertItem = db.prepare(`
      INSERT INTO order_items (order_id, dish_id, dish_name, unit_price, quantity)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const item of cart.items) {
      insertItem.run(orderId, item.dish_id, item.name, item.unit_price, item.quantity);
    }

    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(
      now,
      user.id,
    );

    db.exec('COMMIT');

    return trackOrder(db, user, orderId);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function advanceSimulatedStatus(db: DatabaseSync, row: OrderRow): OrderRow {
  if (row.status === 'CANCELLED' || row.status === 'DELIVERED') {
    return row;
  }
  const elapsed = Date.now() - row.created_at;
  let computedStatus: OrderStatus = 'PLACED';
  const history: Array<{ status: OrderStatus; at: string }> = [];

  for (const step of STATUS_SCHEDULE_MS) {
    if (elapsed >= step.afterMs) {
      computedStatus = step.status;
      history.push({
        status: step.status,
        at: new Date(row.created_at + step.afterMs).toISOString(),
      });
    }
  }

  if (computedStatus !== row.status) {
    const now = Date.now();
    db.prepare(`
      UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ?
    `).run(computedStatus, JSON.stringify(history), now, row.id);
    return {
      ...row,
      status: computedStatus,
      status_history_json: JSON.stringify(history),
      updated_at: now,
    };
  }
  return row;
}

function formatOrder(db: DatabaseSync, row: OrderRow) {
  const updated = advanceSimulatedStatus(db, row);
  const items = db
    .prepare('SELECT dish_id, dish_name, unit_price, quantity FROM order_items WHERE order_id = ?')
    .all(updated.id) as unknown as Array<{
    dish_id: string;
    dish_name: string;
    unit_price: number;
    quantity: number;
  }>;

  return {
    order_id: updated.id,
    restaurant_id: updated.restaurant_id,
    restaurant_name: updated.restaurant_name,
    delivery_address: updated.delivery_address,
    status: updated.status,
    status_history: JSON.parse(updated.status_history_json) as Array<{
      status: OrderStatus;
      at: string;
    }>,
    items,
    subtotal: updated.subtotal,
    delivery_fee: updated.delivery_fee,
    total: updated.total,
    eta_minutes: updated.eta_minutes,
    created_at: new Date(updated.created_at).toISOString(),
    updated_at: new Date(updated.updated_at).toISOString(),
  };
}

export function trackOrder(db: DatabaseSync, user: UserProfile, orderId: string) {
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(orderId, user.id) as OrderRow | undefined;

  if (!row) {
    throw new CommerceError('ORDER_NOT_FOUND', `Order ${orderId} not found for this user.`);
  }
  return formatOrder(db, row);
}

export function listOrders(db: DatabaseSync, user: UserProfile) {
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(user.id) as unknown as OrderRow[];

  return rows.map((row) => formatOrder(db, row));
}

export function cancelOrder(db: DatabaseSync, user: UserProfile, orderId: string) {
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(orderId, user.id) as OrderRow | undefined;

  if (!row) {
    throw new CommerceError('ORDER_NOT_FOUND', `Order ${orderId} not found for this user.`);
  }

  const current = advanceSimulatedStatus(db, row);
  if (current.status === 'CANCELLED') {
    return formatOrder(db, current);
  }
  if (current.status !== 'PLACED' && current.status !== 'ACCEPTED') {
    throw new CommerceError(
      'ORDER_CANNOT_BE_CANCELLED',
      `Order is already ${current.status} and cannot be cancelled.`,
      { current_status: current.status },
    );
  }

  const now = Date.now();
  const history = JSON.parse(current.status_history_json) as Array<{
    status: OrderStatus;
    at: string;
  }>;
  history.push({ status: 'CANCELLED', at: new Date(now).toISOString() });

  db.prepare(`
    UPDATE orders SET status = 'CANCELLED', status_history_json = ?, updated_at = ? WHERE id = ?
  `).run(JSON.stringify(history), now, current.id);

  return trackOrder(db, user, orderId);
}

export function getUserPreferences(db: DatabaseSync, user: UserProfile) {
  const rows = db
    .prepare(`
      SELECT oi.dish_id, oi.dish_name, o.restaurant_id, o.restaurant_name, COUNT(*) AS times_ordered
      FROM order_items oi
      INNER JOIN orders o ON o.id = oi.order_id
      WHERE o.user_id = ? AND o.status != 'CANCELLED'
      GROUP BY oi.dish_id, o.restaurant_id
      ORDER BY times_ordered DESC
      LIMIT 5
    `)
    .all(user.id) as unknown as Array<{
    dish_id: string;
    dish_name: string;
    restaurant_id: string;
    restaurant_name: string;
    times_ordered: number;
  }>;

  return rows;
}
