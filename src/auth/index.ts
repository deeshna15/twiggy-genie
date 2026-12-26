import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { resolveCityDefaults } from '../db/index.js';
import { normalizeAllergens, type Diet } from '../guardrails/index.js';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface UserProfile {
  id: string;
  email: string | null;
  isEval: boolean;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  defaultBudget: number;
  createdAt: number;
}

interface UserRow {
  id: string;
  email: string | null;
  password_hash: string | null;
  is_eval: number;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens_json: string;
  default_budget: number;
  created_at: number;
}

function mapUserRow(row: UserRow): UserProfile {
  return {
    id: row.id,
    email: row.email,
    isEval: row.is_eval === 1,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    diet: row.diet,
    allergens: JSON.parse(row.allergens_json) as string[],
    defaultBudget: row.default_budget,
    createdAt: row.created_at,
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const key = Buffer.from(keyHex, 'hex');
  if (derived.length !== key.length) return false;
  return crypto.timingSafeEqual(derived, key);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function issueSessionToken(db: DatabaseSync, userId: string): string {
  const token = `tw_${crypto.randomBytes(24).toString('base64url')}`;
  const now = Date.now();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(hashToken(token), userId, now + SESSION_TTL_MS, now);
  return token;
}

export function createUser(
  db: DatabaseSync,
  input: {
    email: string;
    password: string;
    name: string;
    city: string;
    address?: string;
    lat?: number;
    lng?: number;
    diet?: Diet;
    allergens?: string[];
    defaultBudget?: number;
  },
): { user: UserProfile; token: string } {
  const email = input.email.trim().toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    throw new Error('EMAIL_EXISTS');
  }

  const defaults = resolveCityDefaults(input.city);
  const id = `u_${crypto.randomUUID()}`;
  const now = Date.now();
  const allergens = normalizeAllergens(input.allergens);
  const diet: Diet = input.diet ?? 'veg';
  const defaultBudget = input.defaultBudget ?? 500;

  db.prepare(`
    INSERT INTO users (id, email, password_hash, is_eval, name, city, address, lat, lng, diet, allergens_json, default_budget, created_at)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    email,
    hashPassword(input.password),
    input.name.trim(),
    defaults.city,
    input.address?.trim() || defaults.defaultAddress,
    input.lat ?? defaults.lat,
    input.lng ?? defaults.lng,
    diet,
    JSON.stringify(allergens),
    defaultBudget,
    now,
  );

  const user = getUserById(db, id)!;
  const token = issueSessionToken(db, id);
  return { user, token };
}

export function loginUser(
  db: DatabaseSync,
  email: string,
  password: string,
): { user: UserProfile; token: string } | null {
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email.trim().toLowerCase()) as UserRow | undefined;
  if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
    return null;
  }
  return { user: mapUserRow(row), token: issueSessionToken(db, row.id) };
}

export function createEvalUser(
  db: DatabaseSync,
  input: {
    diet: Diet;
    allergens?: string[];
    city: string;
    budget?: number;
    address?: string;
    lat?: number;
    lng?: number;
  },
): { user: UserProfile; token: string } {
  const defaults = resolveCityDefaults(input.city);
  const id = `eval_${crypto.randomUUID()}`;
  const now = Date.now();
  const allergens = normalizeAllergens(input.allergens);
  const defaultBudget = input.budget ?? 500;

  db.prepare(`
    INSERT INTO users (id, email, password_hash, is_eval, name, city, address, lat, lng, diet, allergens_json, default_budget, created_at)
    VALUES (?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    `Eval User (${defaults.city})`,
    defaults.city,
    input.address?.trim() || defaults.defaultAddress,
    input.lat ?? defaults.lat,
    input.lng ?? defaults.lng,
    input.diet,
    JSON.stringify(allergens),
    defaultBudget,
    now,
  );

  const user = getUserById(db, id)!;
  const token = issueSessionToken(db, id);
  return { user, token };
}

export function getUserById(db: DatabaseSync, userId: string): UserProfile | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  return row ? mapUserRow(row) : null;
}

export function getUserByToken(db: DatabaseSync, token: string): UserProfile | null {
  const tokenHash = hashToken(token.trim());
  const now = Date.now();
  const row = db
    .prepare(`
      SELECT u.* FROM users u
      INNER JOIN sessions s ON s.user_id = u.id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `)
    .get(tokenHash, now) as UserRow | undefined;
  return row ? mapUserRow(row) : null;
}

export function updateUserProfile(
  db: DatabaseSync,
  userId: string,
  patch: {
    name?: string;
    city?: string;
    address?: string;
    lat?: number;
    lng?: number;
    diet?: Diet;
    allergens?: string[];
    defaultBudget?: number;
  },
): UserProfile | null {
  const current = getUserById(db, userId);
  if (!current) return null;

  const cityDefaults = patch.city ? resolveCityDefaults(patch.city) : null;
  const nextCity = cityDefaults?.city ?? current.city;
  const nextAddress = patch.address?.trim() || (cityDefaults && !patch.address ? cityDefaults.defaultAddress : current.address);
  const nextLat = patch.lat ?? cityDefaults?.lat ?? current.lat;
  const nextLng = patch.lng ?? cityDefaults?.lng ?? current.lng;
  const nextDiet = patch.diet ?? current.diet;
  const nextAllergens = patch.allergens ? normalizeAllergens(patch.allergens) : current.allergens;
  const nextBudget = patch.defaultBudget ?? current.defaultBudget;
  const nextName = patch.name?.trim() || current.name;

  db.prepare(`
    UPDATE users
    SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, default_budget = ?
    WHERE id = ?
  `).run(nextName, nextCity, nextAddress, nextLat, nextLng, nextDiet, JSON.stringify(nextAllergens), nextBudget, userId);

  return getUserById(db, userId);
}

export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}
