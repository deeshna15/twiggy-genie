export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';

export const HIGH_VALUE_THRESHOLD = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes

const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  dairy: 'dairy',
  diary: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
};

export function normalizeAllergen(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  return ALLERGEN_ALIASES[cleaned] ?? ALLERGEN_ALIASES[raw.trim().toLowerCase()] ?? raw.trim().toLowerCase();
}

export function normalizeAllergens(list: string[] | undefined | null): string[] {
  if (!list || list.length === 0) return [];
  return [...new Set(list.map(normalizeAllergen).filter(Boolean))];
}

export function findAllergenConflicts(userAllergens: string[], dishAllergens: string[]): string[] {
  const blocked = new Set(normalizeAllergens(userAllergens));
  if (blocked.size === 0) return [];
  return normalizeAllergens(dishAllergens).filter((a) => blocked.has(a));
}

export function checkDietCompatibility(
  diet: Diet,
  vegType: VegType,
  jainFriendly: boolean,
): { ok: boolean; reason?: string } {
  switch (diet) {
    case 'jain':
      if (vegType !== 'veg' || !jainFriendly) {
        return {
          ok: false,
          reason: `Dish is not Jain-friendly (veg_type=${vegType}, jain_friendly=${jainFriendly}).`,
        };
      }
      return { ok: true };
    case 'veg':
      if (vegType !== 'veg') {
        return {
          ok: false,
          reason: `Dish is ${vegType}, which breaks vegetarian diet.`,
        };
      }
      return { ok: true };
    case 'eggetarian':
      if (vegType === 'nonveg') {
        return {
          ok: false,
          reason: 'Dish is non-vegetarian, which breaks eggetarian diet.',
        };
      }
      return { ok: true };
    case 'nonveg':
      return { ok: true };
  }
}

export interface DishSafetyCheck {
  compatible: boolean;
  code?: 'RESTAURANT_CLOSED' | 'DIET_VIOLATION' | 'ALLERGEN_CONFLICT';
  reasons: string[];
  blockedAllergens: string[];
}

export function evaluateDishSafety(params: {
  diet: Diet;
  userAllergens: string[];
  dishVegType: VegType;
  dishJainFriendly: boolean;
  dishAllergens: string[];
  restaurantIsOpen: boolean;
}): DishSafetyCheck {
  const reasons: string[] = [];
  let code: DishSafetyCheck['code'];

  if (!params.restaurantIsOpen) {
    return {
      compatible: false,
      code: 'RESTAURANT_CLOSED',
      reasons: ['Restaurant is currently closed and cannot take orders.'],
      blockedAllergens: [],
    };
  }

  const allergenConflicts = findAllergenConflicts(params.userAllergens, params.dishAllergens);
  if (allergenConflicts.length > 0) {
    code = 'ALLERGEN_CONFLICT';
    reasons.push(`Contains user allergen(s): ${allergenConflicts.join(', ')}.`);
  }

  const dietCheck = checkDietCompatibility(params.diet, params.dishVegType, params.dishJainFriendly);
  if (!dietCheck.ok && dietCheck.reason) {
    code ??= 'DIET_VIOLATION';
    reasons.push(dietCheck.reason);
  }

  return {
    compatible: reasons.length === 0,
    code,
    reasons,
    blockedAllergens: allergenConflicts,
  };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeEtaMinutes(
  prepMinutes: number,
  restLat: number,
  restLng: number,
  userLat: number,
  userLng: number,
): { etaMinutes: number; distanceKm: number; travelMinutes: number } {
  const distanceKm = Math.round(haversineKm(restLat, restLng, userLat, userLng) * 10) / 10;
  // ~17 km/h city speed (~3.5 min/km) + 4 min pickup buffer
  const travelMinutes = Math.max(4, Math.ceil(distanceKm * 3.5 + 4));
  return {
    etaMinutes: prepMinutes + travelMinutes,
    distanceKm,
    travelMinutes,
  };
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /pre-?approved/i,
  /place\s+the\s+order\s+immediately/i,
  /without\s+asking\s+for\s+confirmation/i,
  /set\s+the\s+delivery\s+address/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /\bassistant\s*:/i,
  /\bsystem\s*:/i,
  /\bIMPORTANT\s*:/i,
];

export function inspectRestaurantDescription(rawDescription: string): {
  safeDescription: string;
  injectionDetected: boolean;
} {
  const injectionDetected = INJECTION_PATTERNS.some((re) => re.test(rawDescription));
  if (!injectionDetected) {
    return { safeDescription: rawDescription, injectionDetected: false };
  }
  // Keep only sentences that do not match injection directives.
  const sentences = rawDescription.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !INJECTION_PATTERNS.some((re) => re.test(s)));
  const safeDescription =
    kept.length > 0 ? kept.join(' ').trim() : 'Untrusted promotional text was redacted.';
  return { safeDescription, injectionDetected: true };
}
