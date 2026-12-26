import type { DatabaseSync } from 'node:sqlite';
import { CITY_COORDS } from '../db/index.js';
import type { UserProfile } from '../auth/index.js';
import { searchRestaurants, type DishSummary } from '../commerce/service.js';

export type MealSlot = 'breakfast' | 'lunch' | 'evening_snacks' | 'dinner' | 'late_night';

export interface WeatherSnapshot {
  temperature_c: number | null;
  condition: string;
  is_rainy: boolean;
  is_hot: boolean;
  is_cool: boolean;
  source: 'open-meteo' | 'fallback';
}

export interface ContextSuggestions {
  city: string;
  local_time_ist: string;
  meal_slot: MealSlot;
  meal_label: string;
  weather: WeatherSnapshot;
  headline: string;
  recommended_tags: {
    min_spice?: number;
    max_spice?: number;
    preferred_cuisines: string[];
  };
  suggested_dishes: Array<DishSummary & { restaurant_name: string; cuisine: string }>;
}

const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000;
const weatherCache = new Map<string, { at: number; data: WeatherSnapshot }>();

function decodeWeatherCode(code: number): { condition: string; isRainy: boolean } {
  if (code === 0) return { condition: 'Clear sky', isRainy: false };
  if ([1, 2, 3].includes(code)) return { condition: 'Partly cloudy', isRainy: false };
  if ([45, 48].includes(code)) return { condition: 'Misty', isRainy: false };
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) {
    return { condition: 'Rainy', isRainy: true };
  }
  if ([95, 96, 99].includes(code)) return { condition: 'Thunderstorm', isRainy: true };
  return { condition: 'Pleasant', isRainy: false };
}

export async function fetchCityWeather(city: string): Promise<WeatherSnapshot> {
  const key = city.trim().toLowerCase();
  const cached = weatherCache.get(key);
  if (cached && Date.now() - cached.at < WEATHER_CACHE_TTL_MS) {
    return cached.data;
  }

  const coords = CITY_COORDS[city] ?? CITY_COORDS.Bengaluru;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lng}&current=temperature_2m,weather_code`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      current?: { temperature_2m?: number; weather_code?: number };
    };
    const temp = typeof json.current?.temperature_2m === 'number' ? Math.round(json.current.temperature_2m) : null;
    const code = typeof json.current?.weather_code === 'number' ? json.current.weather_code : -1;
    const decoded = decodeWeatherCode(code);
    const data: WeatherSnapshot = {
      temperature_c: temp,
      condition: decoded.condition,
      is_rainy: decoded.isRainy,
      is_hot: temp !== null && temp >= 31,
      is_cool: temp !== null && temp <= 21,
      source: 'open-meteo',
    };
    weatherCache.set(key, { at: Date.now(), data });
    return data;
  } catch {
    return {
      temperature_c: null,
      condition: 'Unavailable (using time-of-day only)',
      is_rainy: false,
      is_hot: false,
      is_cool: false,
      source: 'fallback',
    };
  }
}

export function getIstMealContext(date = new Date()): {
  localTimeIst: string;
  hourIst: number;
  mealSlot: MealSlot;
  mealLabel: string;
  preferredCuisines: string[];
} {
  // Compute IST (UTC+5:30) deterministically regardless of host timezone.
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  const hourIst = ist.getUTCHours();
  const minuteIst = String(ist.getUTCMinutes()).padStart(2, '0');
  const localTimeIst = `${String(hourIst).padStart(2, '0')}:${minuteIst} IST`;

  if (hourIst >= 5 && hourIst < 11) {
    return {
      localTimeIst,
      hourIst,
      mealSlot: 'breakfast',
      mealLabel: 'Breakfast',
      preferredCuisines: ['South Indian', 'Healthy'],
    };
  }
  if (hourIst >= 11 && hourIst < 16) {
    return {
      localTimeIst,
      hourIst,
      mealSlot: 'lunch',
      mealLabel: 'Lunch',
      preferredCuisines: ['North Indian', 'Biryani', 'South Indian', 'Healthy'],
    };
  }
  if (hourIst >= 16 && hourIst < 19) {
    return {
      localTimeIst,
      hourIst,
      mealSlot: 'evening_snacks',
      mealLabel: 'Evening Snacks',
      preferredCuisines: ['Street Food', 'Chinese', 'Desserts', 'South Indian'],
    };
  }
  if (hourIst >= 19 && hourIst < 23) {
    return {
      localTimeIst,
      hourIst,
      mealSlot: 'dinner',
      mealLabel: 'Dinner',
      preferredCuisines: ['North Indian', 'Biryani', 'Chinese', 'Seafood', 'South Indian'],
    };
  }
  return {
    localTimeIst,
    hourIst,
    mealSlot: 'late_night',
    mealLabel: 'Late-Night Cravings',
    preferredCuisines: ['Biryani', 'Chinese', 'Street Food', 'Desserts'],
  };
}

export function buildContextHeadline(
  mealLabel: string,
  city: string,
  weather: WeatherSnapshot,
): string {
  if (weather.is_rainy) {
    return `Rainy ${mealLabel.toLowerCase()} in ${city}${weather.temperature_c !== null ? ` (${weather.temperature_c}°C)` : ''} — perfect for something warm & spicy!`;
  }
  if (weather.is_hot) {
    return `Warm ${mealLabel.toLowerCase()} in ${city} (${weather.temperature_c}°C) — how about something light or cooling?`;
  }
  if (weather.is_cool) {
    return `Cool ${mealLabel.toLowerCase()} in ${city} (${weather.temperature_c}°C) — comforting hot bowls hit right now!`;
  }
  const tempPart = weather.temperature_c !== null ? ` · ${weather.temperature_c}°C ${weather.condition}` : '';
  return `${mealLabel} in ${city}${tempPart} — curated safe picks for you.`;
}

export async function getContextualSuggestions(
  db: DatabaseSync,
  user: UserProfile,
  options?: { skipWeatherFetch?: boolean; now?: Date },
): Promise<ContextSuggestions> {
  const meal = getIstMealContext(options?.now);
  const weather: WeatherSnapshot = options?.skipWeatherFetch
    ? {
        temperature_c: null,
        condition: 'Skipped',
        is_rainy: false,
        is_hot: false,
        is_cool: false,
        source: 'fallback',
      }
    : await fetchCityWeather(user.city);

  const minSpice = weather.is_rainy || weather.is_cool ? 3 : undefined;
  const maxSpice = weather.is_hot ? 2 : undefined;

  const suggested: Array<DishSummary & { restaurant_name: string; cuisine: string }> = [];
  const seenDishIds = new Set<string>();

  for (const cuisine of meal.preferredCuisines) {
    if (suggested.length >= 4) break;
    const res = searchRestaurants(db, user, {
      city: user.city,
      cuisine,
      min_spice: minSpice,
      max_spice: maxSpice,
      max_price: user.defaultBudget,
      only_open: true,
      limit: 3,
    });
    for (const r of res.restaurants) {
      const dish = r.matching_dishes[0];
      if (dish && !seenDishIds.has(dish.id)) {
        seenDishIds.add(dish.id);
        suggested.push({ ...dish, restaurant_name: r.name, cuisine: r.cuisine });
        break;
      }
    }
  }

  // Fallback without spice filter if city/diet/budget combo had fewer than 3 picks.
  if (suggested.length < 3) {
    const res = searchRestaurants(db, user, {
      city: user.city,
      max_price: user.defaultBudget,
      only_open: true,
      limit: 5,
    });
    for (const r of res.restaurants) {
      const dish = r.matching_dishes[0];
      if (dish && !seenDishIds.has(dish.id)) {
        seenDishIds.add(dish.id);
        suggested.push({ ...dish, restaurant_name: r.name, cuisine: r.cuisine });
      }
      if (suggested.length >= 4) break;
    }
  }

  return {
    city: user.city,
    local_time_ist: meal.localTimeIst,
    meal_slot: meal.mealSlot,
    meal_label: meal.mealLabel,
    weather,
    headline: buildContextHeadline(meal.mealLabel, user.city, weather),
    recommended_tags: {
      min_spice: minSpice,
      max_spice: maxSpice,
      preferred_cuisines: meal.preferredCuisines,
    },
    suggested_dishes: suggested,
  };
}
