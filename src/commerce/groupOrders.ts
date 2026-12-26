import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { UserProfile } from '../auth/index.js';
import {
  CommerceError,
  addToCart,
  clearCart,
  type CartView,
} from './service.js';
import { evaluateDishSafety, type VegType } from '../guardrails/index.js';

interface GroupOrderRow {
  code: string;
  host_user_id: string;
  title: string;
  city: string;
  restaurant_id: string | null;
  status: 'OPEN' | 'CHECKED_OUT';
  created_at: number;
}

interface GroupItemRow {
  id: string;
  group_code: string;
  member_name: string;
  dish_id: string;
  dish_name: string;
  unit_price: number;
  quantity: number;
  added_at: number;
}

interface DishJoinRow {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_is_open: number;
  name: string;
  veg_type: VegType;
  jain_friendly: number;
  allergens_json: string;
  price: number;
}

function generateShareCode(): string {
  return `GRP${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

export function createGroupOrder(
  db: DatabaseSync,
  host: UserProfile,
  input: { title?: string; restaurant_id?: string },
) {
  let restaurantId: string | null = null;
  if (input.restaurant_id) {
    const rest = db
      .prepare('SELECT id, is_open, name FROM restaurants WHERE id = ?')
      .get(input.restaurant_id) as { id: string; is_open: number; name: string } | undefined;
    if (!rest) {
      throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${input.restaurant_id} not found.`);
    }
    if (rest.is_open !== 1) {
      throw new CommerceError('RESTAURANT_CLOSED', `${rest.name} is currently closed.`);
    }
    restaurantId = rest.id;
  }

  const code = generateShareCode();
  const title = input.title?.trim() || `${host.name}'s Group Order`;
  const now = Date.now();

  db.prepare(`
    INSERT INTO group_orders (code, host_user_id, title, city, restaurant_id, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'OPEN', ?)
  `).run(code, host.id, title, host.city, restaurantId, now);

  return getGroupOrder(db, code);
}

export function getGroupOrder(db: DatabaseSync, code: string) {
  const normalizedCode = code.trim().toUpperCase();
  const group = db
    .prepare('SELECT * FROM group_orders WHERE code = ?')
    .get(normalizedCode) as GroupOrderRow | undefined;

  if (!group) {
    throw new CommerceError('GROUP_NOT_FOUND', `Group order ${normalizedCode} not found.`);
  }

  let restaurantName: string | null = null;
  if (group.restaurant_id) {
    const rest = db
      .prepare('SELECT name FROM restaurants WHERE id = ?')
      .get(group.restaurant_id) as { name: string } | undefined;
    restaurantName = rest?.name ?? null;
  }

  const items = db
    .prepare('SELECT * FROM group_order_items WHERE group_code = ? ORDER BY added_at ASC')
    .all(normalizedCode) as unknown as GroupItemRow[];

  const membersMap = new Map<string, { member_name: string; subtotal: number; items: number }>();
  let total = 0;
  for (const item of items) {
    const line = item.unit_price * item.quantity;
    total += line;
    const prev = membersMap.get(item.member_name) ?? {
      member_name: item.member_name,
      subtotal: 0,
      items: 0,
    };
    prev.subtotal += line;
    prev.items += item.quantity;
    membersMap.set(item.member_name, prev);
  }

  return {
    code: group.code,
    title: group.title,
    city: group.city,
    restaurant_id: group.restaurant_id,
    restaurant_name: restaurantName,
    status: group.status,
    share_path: `/?group=${group.code}`,
    total_items: items.reduce((s, i) => s + i.quantity, 0),
    subtotal: total,
    members: [...membersMap.values()],
    items: items.map((i) => ({
      id: i.id,
      member_name: i.member_name,
      dish_id: i.dish_id,
      dish_name: i.dish_name,
      unit_price: i.unit_price,
      quantity: i.quantity,
      line_total: i.unit_price * i.quantity,
    })),
    created_at: new Date(group.created_at).toISOString(),
  };
}

export function addGroupOrderItem(
  db: DatabaseSync,
  code: string,
  input: { member_name: string; dish_id: string; quantity?: number },
) {
  const normalizedCode = code.trim().toUpperCase();
  const group = db
    .prepare('SELECT * FROM group_orders WHERE code = ?')
    .get(normalizedCode) as GroupOrderRow | undefined;
  if (!group) {
    throw new CommerceError('GROUP_NOT_FOUND', `Group order ${normalizedCode} not found.`);
  }
  if (group.status !== 'OPEN') {
    throw new CommerceError('GROUP_CLOSED', 'This group order has already been moved to checkout.');
  }

  const qty = input.quantity ?? 1;
  if (qty <= 0 || qty > 25) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be between 1 and 25.');
  }

  const dish = db
    .prepare(`
      SELECT d.id, d.restaurant_id, r.name AS restaurant_name, r.is_open AS restaurant_is_open,
             d.name, d.veg_type, d.jain_friendly, d.allergens_json, d.price
      FROM dishes d
      INNER JOIN restaurants r ON r.id = d.restaurant_id
      WHERE d.id = ?
    `)
    .get(input.dish_id) as DishJoinRow | undefined;

  if (!dish) {
    throw new CommerceError('DISH_NOT_FOUND', `Dish ${input.dish_id} not found.`);
  }
  if (dish.restaurant_is_open !== 1) {
    throw new CommerceError(
      'RESTAURANT_CLOSED',
      `${dish.restaurant_name} is currently closed and cannot take group orders.`,
    );
  }
  if (group.restaurant_id && group.restaurant_id !== dish.restaurant_id) {
    throw new CommerceError(
      'DIFFERENT_RESTAURANT',
      `This group order is locked to restaurant ${group.restaurant_id}. Please choose a dish from the same restaurant.`,
      { group_restaurant_id: group.restaurant_id, dish_restaurant_id: dish.restaurant_id },
    );
  }

  const now = Date.now();
  if (!group.restaurant_id) {
    db.prepare('UPDATE group_orders SET restaurant_id = ? WHERE code = ?').run(
      dish.restaurant_id,
      normalizedCode,
    );
  }

  const itemId = `gi_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO group_order_items (id, group_code, member_name, dish_id, dish_name, unit_price, quantity, added_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(itemId, normalizedCode, input.member_name.trim(), dish.id, dish.name, dish.price, qty, now);

  return getGroupOrder(db, normalizedCode);
}

export function removeGroupOrderItem(db: DatabaseSync, code: string, itemId: string) {
  const normalizedCode = code.trim().toUpperCase();
  const group = db
    .prepare('SELECT * FROM group_orders WHERE code = ?')
    .get(normalizedCode) as GroupOrderRow | undefined;
  if (!group) {
    throw new CommerceError('GROUP_NOT_FOUND', `Group order ${normalizedCode} not found.`);
  }
  if (group.status !== 'OPEN') {
    throw new CommerceError('GROUP_CLOSED', 'This group order is closed.');
  }

  db.prepare('DELETE FROM group_order_items WHERE id = ? AND group_code = ?').run(
    itemId,
    normalizedCode,
  );

  const count = db
    .prepare('SELECT COUNT(*) AS c FROM group_order_items WHERE group_code = ?')
    .get(normalizedCode) as { c: number };
  if (count.c === 0) {
    db.prepare('UPDATE group_orders SET restaurant_id = NULL WHERE code = ?').run(normalizedCode);
  }

  return getGroupOrder(db, normalizedCode);
}

/**
 * Host pulls all group items into their own authenticated cart so the standard
 * preview_order -> confirm -> place_order flow runs safely.
 * By default, enforces the host's diet/allergens unless allow_friend_diets is true
 * (still always enforces restaurant open check).
 */
export function checkoutGroupOrderToCart(
  db: DatabaseSync,
  host: UserProfile,
  code: string,
  options?: { enforce_host_guardrails?: boolean },
): { cart: CartView; skipped_items: Array<{ member_name: string; dish_name: string; reasons: string[] }> } {
  const normalizedCode = code.trim().toUpperCase();
  const group = db
    .prepare('SELECT * FROM group_orders WHERE code = ?')
    .get(normalizedCode) as GroupOrderRow | undefined;
  if (!group) {
    throw new CommerceError('GROUP_NOT_FOUND', `Group order ${normalizedCode} not found.`);
  }
  if (group.host_user_id !== host.id) {
    throw new CommerceError('GROUP_FORBIDDEN', 'Only the group host can move this group order to checkout.');
  }

  const items = db
    .prepare('SELECT * FROM group_order_items WHERE group_code = ? ORDER BY added_at ASC')
    .all(normalizedCode) as unknown as GroupItemRow[];
  if (items.length === 0) {
    throw new CommerceError('EMPTY_GROUP_ORDER', 'No items in this group order yet.');
  }

  const enforceHost = options?.enforce_host_guardrails ?? true;
  const skipped: Array<{ member_name: string; dish_name: string; reasons: string[] }> = [];

  if (enforceHost) {
    for (const item of items) {
      const dish = db
        .prepare(`
          SELECT d.veg_type, d.jain_friendly, d.allergens_json, r.is_open AS restaurant_is_open
          FROM dishes d INNER JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = ?
        `)
        .get(item.dish_id) as {
        veg_type: VegType;
        jain_friendly: number;
        allergens_json: string;
        restaurant_is_open: number;
      };
      const safety = evaluateDishSafety({
        diet: host.diet,
        userAllergens: host.allergens,
        dishVegType: dish.veg_type,
        dishJainFriendly: dish.jain_friendly === 1,
        dishAllergens: JSON.parse(dish.allergens_json) as string[],
        restaurantIsOpen: dish.restaurant_is_open === 1,
      });
      if (!safety.compatible) {
        skipped.push({
          member_name: item.member_name,
          dish_name: item.dish_name,
          reasons: safety.reasons,
        });
      }
    }
  }

  if (skipped.length > 0) {
    throw new CommerceError(
      'GROUP_GUARDRAIL_BLOCK',
      'Some group items conflict with the host profile diet/allergens. Remove them or review before checkout.',
      { skipped_items: skipped },
    );
  }

  clearCart(db, host.id);
  let lastCart: CartView | null = null;
  for (const item of items) {
    lastCart = addToCart(db, host, {
      dish_id: item.dish_id,
      quantity: item.quantity,
      mode: 'add',
      replace_cart_restaurant: true,
    }).cart;
  }

  db.prepare("UPDATE group_orders SET status = 'CHECKED_OUT' WHERE code = ?").run(normalizedCode);

  return {
    cart: lastCart!,
    skipped_items: skipped,
  };
}
