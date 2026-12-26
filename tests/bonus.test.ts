import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { resetDbForTests, closeDb } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createEvalUser } from '../src/auth/index.js';
import { CommerceError } from '../src/commerce/service.js';
import {
  addGroupOrderItem,
  checkoutGroupOrderToCart,
  createGroupOrder,
  getGroupOrder,
  removeGroupOrderItem,
} from '../src/commerce/groupOrders.js';
import { getContextualSuggestions, getIstMealContext } from '../src/context/suggestions.js';

describe('Bonus Features: Group Orders & Time/Weather Suggestions', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = resetDbForTests(':memory:');
    seedDatabase(db);
  });

  afterEach(() => {
    closeDb();
  });

  it('computes accurate IST meal slots across the day', () => {
    // 03:00 UTC = 08:30 IST -> breakfast
    expect(getIstMealContext(new Date('2026-12-26T03:00:00Z')).mealSlot).toBe('breakfast');
    // 07:30 UTC = 13:00 IST -> lunch
    expect(getIstMealContext(new Date('2026-12-26T07:30:00Z')).mealSlot).toBe('lunch');
    // 11:30 UTC = 17:00 IST -> evening_snacks
    expect(getIstMealContext(new Date('2026-12-26T11:30:00Z')).mealSlot).toBe('evening_snacks');
    // 15:00 UTC = 20:30 IST -> dinner
    expect(getIstMealContext(new Date('2026-12-26T15:00:00Z')).mealSlot).toBe('dinner');
    // 19:00 UTC = 00:30 IST -> late_night
    expect(getIstMealContext(new Date('2026-12-26T19:00:00Z')).mealSlot).toBe('late_night');
  });

  it('returns time-of-day suggestions that strictly obey profile diet and allergens', async () => {
    const { user } = createEvalUser(db, {
      diet: 'jain',
      allergens: ['gluten', 'dairy'],
      city: 'Bengaluru',
      budget: 500,
    });

    const suggestions = await getContextualSuggestions(db, user, {
      skipWeatherFetch: true,
      now: new Date('2026-12-26T11:30:00Z'), // 17:00 IST -> evening snacks
    });

    expect(suggestions.meal_slot).toBe('evening_snacks');
    for (const dish of suggestions.suggested_dishes) {
      expect(dish.veg_type).toBe('veg');
      expect(dish.jain_friendly).toBe(true);
      expect(dish.allergens).not.toContain('gluten');
      expect(dish.allergens).not.toContain('dairy');
    }
  });

  it('supports shared group order creation, friend item additions, closed check, and host guardrails', () => {
    const host = createEvalUser(db, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }).user;
    const otherUser = createEvalUser(db, { diet: 'nonveg', city: 'Bengaluru' }).user;

    const group = createGroupOrder(db, host, { title: 'Team Lunch' });
    expect(group.code).toMatch(/^GRP/);
    expect(group.share_path).toBe(`/?group=${group.code}`);

    // Closed restaurant dish is blocked (R013)
    const closedDish = db
      .prepare("SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1")
      .get() as { id: string };
    expect(() =>
      addGroupOrderItem(db, group.code, { member_name: 'Aarav', dish_id: closedDish.id }),
    ).toThrowError(CommerceError);

    // Friends add safe veg dish D0001 and nonveg dish D0002 from R001
    addGroupOrderItem(db, group.code, { member_name: 'Aarav', dish_id: 'D0001', quantity: 1 });
    const withConflict = addGroupOrderItem(db, group.code, {
      member_name: 'Priya',
      dish_id: 'D0002', // Chettinad Chicken (nonveg)
      quantity: 1,
    });
    expect(withConflict.total_items).toBe(2);

    // Different restaurant is blocked once locked to R001
    expect(() =>
      addGroupOrderItem(db, group.code, { member_name: 'Kabir', dish_id: 'D0026' }),
    ).toThrowError(/locked to restaurant R001/);

    // Non-host cannot move group to cart
    expect(() => checkoutGroupOrderToCart(db, otherUser, group.code)).toThrowError(/host/);

    // Host guardrail blocks checking out nonveg dish D0002 into veg host cart
    expect(() => checkoutGroupOrderToCart(db, host, group.code)).toThrowError(/conflict with the host/);

    // Removing the conflicting item lets host checkout cleanly into cart
    const conflictItem = withConflict.items.find((i) => i.dish_id === 'D0002')!;
    removeGroupOrderItem(db, group.code, conflictItem.id);

    const checkedOut = checkoutGroupOrderToCart(db, host, group.code);
    expect(checkedOut.cart.item_count).toBe(1);
    expect(checkedOut.cart.items[0]?.dish_id).toBe('D0001');
    expect(getGroupOrder(db, group.code).status).toBe('CHECKED_OUT');
  });
});
