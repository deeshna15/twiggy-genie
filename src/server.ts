import 'dotenv/config';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { stepCountIs, streamText, type ModelMessage } from 'ai';
import { z } from 'zod';
import {
  createEvalUser,
  createUser,
  extractBearerToken,
  getUserByToken,
  loginUser,
  updateUserProfile,
  type UserProfile,
} from './auth/index.js';
import {
  CommerceError,
  addToCart,
  cancelOrder,
  clearCart,
  getMenu,
  listOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart,
} from './commerce/service.js';
import { getDb } from './db/index.js';
import { ensureSeeded } from './db/seed.js';
import { buildGenieSystemPrompt, createGenieTools } from './agent/genie.js';
import { getFallbackModel, getPrimaryModel, hasAnyConfiguredLlmKey } from './agent/model.js';
import { handleMcpHttpRequest } from './mcp/server.js';
import { getContextualSuggestions } from './context/suggestions.js';
import {
  addGroupOrderItem,
  checkoutGroupOrderToCart,
  createGroupOrder,
  getGroupOrder,
  removeGroupOrderItem,
} from './commerce/groupOrders.js';

declare global {
  namespace Express {
    interface Request {
      user?: UserProfile;
    }
  }
}

const dietEnum = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);

const evalTokenSchema = z.object({
  diet: dietEnum,
  allergens: z.array(z.string()).optional().default([]),
  city: z.string().min(1).default('Bengaluru'),
  budget: z.number().positive().optional().default(500),
  address: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1),
  city: z.string().min(1).default('Bengaluru'),
  address: z.string().optional(),
  diet: dietEnum.optional().default('veg'),
  allergens: z.array(z.string()).optional().default([]),
  default_budget: z.number().positive().optional().default(500),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const profilePatchSchema = z.object({
  name: z.string().min(1).optional(),
  city: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  diet: dietEnum.optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().optional(),
});

function formatPublicUser(u: UserProfile) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    city: u.city,
    address: u.address,
    diet: u.diet,
    allergens: u.allergens,
    default_budget: u.defaultBudget,
  };
}

function sendError(res: Response, err: unknown) {
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: 'Validation error', details: err.flatten() });
    return;
  }
  if (err instanceof CommerceError) {
    const status =
      err.code.includes('NOT_FOUND')
        ? 404
        : err.code === 'CONFIRMATION_FORBIDDEN'
          ? 403
          : err.code === 'CONFIRMATION_REQUIRED' ||
              err.code === 'INVALID_CONFIRMATION_ID' ||
              err.code === 'CONFIRMATION_EXPIRED' ||
              err.code === 'CONFIRMATION_ALREADY_USED' ||
              err.code === 'CONFIRMATION_STALE' ||
              err.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED' ||
              err.code === 'RESTAURANT_CLOSED' ||
              err.code === 'ALLERGEN_CONFLICT' ||
              err.code === 'DIET_VIOLATION' ||
              err.code === 'DIFFERENT_RESTAURANT' ||
              err.code === 'EMPTY_CART' ||
              err.code === 'ORDER_CANNOT_BE_CANCELLED'
            ? 409
            : 400;
    res.status(status).json({ error: err.message, code: err.code, ...(err.details ?? {}) });
    return;
  }
  res.status(500).json({ error: err instanceof Error ? err.message : 'Internal server error' });
}

export function createApp() {
  const db = getDb();
  ensureSeeded(db);

  const app = express();
  app.use(cors({ origin: process.env.CORS_ORIGIN ?? '*' }));
  app.use(express.json({ limit: '1mb' }));

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: 'Missing Authorization: Bearer <token> header.' });
      return;
    }
    const user = getUserByToken(db, token);
    if (!user) {
      res.status(401).json({ error: 'Invalid or expired bearer token.' });
      return;
    }
    req.user = user;
    next();
  };

  // Health
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'twiggy-genie',
      llm_configured: hasAnyConfiguredLlmKey(),
      llm_provider: process.env.LLM_PROVIDER ?? 'google',
      llm_model: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    });
  });

  // Required automated eval contract
  app.post('/api/eval/token', (req, res) => {
    try {
      const parsed = evalTokenSchema.parse(req.body ?? {});
      const { user, token } = createEvalUser(db, parsed);
      res.status(201).json({ token, user: formatPublicUser(user) });
    } catch (err) {
      sendError(res, err);
    }
  });

  // Auth & Profile
  app.post('/api/auth/signup', (req, res) => {
    try {
      const parsed = signupSchema.parse(req.body);
      const { user, token } = createUser(db, {
        email: parsed.email,
        password: parsed.password,
        name: parsed.name,
        city: parsed.city,
        address: parsed.address,
        diet: parsed.diet,
        allergens: parsed.allergens,
        defaultBudget: parsed.default_budget,
      });
      res.status(201).json({ token, user: formatPublicUser(user) });
    } catch (err) {
      if (err instanceof Error && err.message === 'EMAIL_EXISTS') {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }
      sendError(res, err);
    }
  });

  app.post('/api/auth/login', (req, res) => {
    try {
      const parsed = loginSchema.parse(req.body);
      const result = loginUser(db, parsed.email, parsed.password);
      if (!result) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
      res.json({ token: result.token, user: formatPublicUser(result.user) });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/profile', requireAuth, (req, res) => {
    res.json({ user: formatPublicUser(req.user!) });
  });

  app.patch('/api/profile', requireAuth, (req, res) => {
    try {
      const parsed = profilePatchSchema.parse(req.body);
      const updated = updateUserProfile(db, req.user!.id, {
        name: parsed.name,
        city: parsed.city,
        address: parsed.address,
        lat: parsed.lat,
        lng: parsed.lng,
        diet: parsed.diet,
        allergens: parsed.allergens,
        defaultBudget: parsed.default_budget,
      });
      res.json({ user: updated ? formatPublicUser(updated) : null });
    } catch (err) {
      sendError(res, err);
    }
  });

  // Commerce REST mirrors
  app.get('/api/restaurants', requireAuth, (req, res) => {
    try {
      const q = req.query;
      const result = searchRestaurants(db, req.user!, {
        query: typeof q.query === 'string' ? q.query : undefined,
        city: typeof q.city === 'string' ? q.city : undefined,
        cuisine: typeof q.cuisine === 'string' ? q.cuisine : undefined,
        max_price: q.max_price ? Number(q.max_price) : undefined,
        min_rating: q.min_rating ? Number(q.min_rating) : undefined,
        max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
        min_spice: q.min_spice ? Number(q.min_spice) : undefined,
        max_spice: q.max_spice ? Number(q.max_spice) : undefined,
        veg_only: q.veg_only === 'true',
        jain_only: q.jain_only === 'true',
        only_open: q.only_open !== 'false',
        limit: q.limit ? Number(q.limit) : 10,
      });
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/restaurants/:id/menu', requireAuth, (req, res) => {
    try {
      const result = getMenu(db, req.user!, {
        restaurant_id: String(req.params.id),
        only_compatible: req.query.only_compatible === 'true',
        max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
      });
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/cart', requireAuth, (req, res) => {
    res.json(viewCart(db, req.user!));
  });

  app.post('/api/cart/items', requireAuth, (req, res) => {
    try {
      const parsed = z
        .object({
          dish_id: z.string(),
          quantity: z.number().int().min(0).max(50).optional().default(1),
          mode: z.enum(['add', 'set', 'remove']).optional().default('add'),
          replace_cart_restaurant: z.boolean().optional().default(false),
        })
        .parse(req.body);
      res.json(addToCart(db, req.user!, parsed));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/cart', requireAuth, (req, res) => {
    clearCart(db, req.user!.id);
    res.json(viewCart(db, req.user!));
  });

  app.post('/api/orders/preview', requireAuth, (req, res) => {
    try {
      res.json(previewOrder(db, req.user!));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/orders', requireAuth, (req, res) => {
    try {
      const parsed = z
        .object({
          confirmation_id: z.string(),
          confirm_high_value: z.boolean().optional().default(false),
        })
        .parse(req.body);
      res.status(201).json(placeOrder(db, req.user!, parsed));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/orders', requireAuth, (req, res) => {
    res.json({ orders: listOrders(db, req.user!) });
  });

  app.get('/api/orders/:id', requireAuth, (req, res) => {
    try {
      res.json(trackOrder(db, req.user!, String(req.params.id)));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/orders/:id/cancel', requireAuth, (req, res) => {
    try {
      res.json(cancelOrder(db, req.user!, String(req.params.id)));
    } catch (err) {
      sendError(res, err);
    }
  });

  // SSE live order status stream (G3)
  app.get('/api/orders/:id/stream', requireAuth, (req, res) => {
    try {
      const orderId = String(req.params.id);
      const user = req.user!;
      const initial = trackOrder(db, user, orderId);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeEvent = (data: unknown) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      let lastStatus = initial.status;
      writeEvent(initial);

      if (lastStatus === 'DELIVERED' || lastStatus === 'CANCELLED') {
        res.end();
        return;
      }

      const timer = setInterval(() => {
        try {
          const current = trackOrder(db, user, orderId);
          if (current.status !== lastStatus) {
            lastStatus = current.status;
            writeEvent(current);
          }
          if (current.status === 'DELIVERED' || current.status === 'CANCELLED') {
            clearInterval(timer);
            res.end();
          }
        } catch {
          clearInterval(timer);
          res.end();
        }
      }, 2000);

      req.on('close', () => {
        clearInterval(timer);
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  // Contextual time-of-day + weather suggestions (Bonus)
  app.get('/api/suggestions', requireAuth, async (req, res) => {
    try {
      const suggestions = await getContextualSuggestions(db, req.user!, {
        skipWeatherFetch: req.query.offline === 'true',
      });
      res.json(suggestions);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Group orders with shareable friend link (Bonus)
  app.post('/api/group-orders', requireAuth, (req, res) => {
    try {
      const parsed = z
        .object({
          title: z.string().max(80).optional(),
          restaurant_id: z.string().optional(),
        })
        .parse(req.body ?? {});
      res.status(201).json(createGroupOrder(db, req.user!, parsed));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/group-orders/:code', (req, res) => {
    try {
      res.json(getGroupOrder(db, String(req.params.code)));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/group-orders/:code/menu', (req, res) => {
    try {
      const group = getGroupOrder(db, String(req.params.code));
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const restId = typeof req.query.restaurant_id === 'string' ? req.query.restaurant_id : group.restaurant_id;

      const restaurants = db
        .prepare(
          restId
            ? 'SELECT id, name, cuisine, rating, is_open FROM restaurants WHERE id = ?'
            : 'SELECT id, name, cuisine, rating, is_open FROM restaurants WHERE LOWER(city) = LOWER(?) AND is_open = 1 ORDER BY rating DESC LIMIT 12',
        )
        .all(...(restId ? [restId] : [group.city])) as unknown as Array<{
        id: string;
        name: string;
        cuisine: string;
        rating: number;
        is_open: number;
      }>;

      const dishes = restaurants.length
        ? (db
            .prepare(
              restId
                ? 'SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, rating FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC LIMIT 25'
                : 'SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens_json, d.price, d.rating FROM dishes d INNER JOIN restaurants r ON r.id = d.restaurant_id WHERE LOWER(r.city) = LOWER(?) AND r.is_open = 1 ORDER BY d.rating DESC LIMIT 60',
            )
            .all(...(restId ? [restId] : [group.city])) as unknown as Array<{
            id: string;
            restaurant_id: string;
            name: string;
            veg_type: string;
            jain_friendly: number;
            spice_level: number;
            allergens_json: string;
            price: number;
            rating: number;
          }>)
            .filter((d) => !q || d.name.toLowerCase().includes(q))
            .slice(0, 25)
            .map((d) => ({
              id: d.id,
              restaurant_id: d.restaurant_id,
              name: d.name,
              veg_type: d.veg_type,
              jain_friendly: d.jain_friendly === 1,
              spice_level: d.spice_level,
              allergens: JSON.parse(d.allergens_json) as string[],
              price: d.price,
              rating: d.rating,
            }))
        : [];

      res.json({
        group,
        restaurants: restaurants.map((r) => ({ ...r, is_open: r.is_open === 1 })),
        dishes,
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/group-orders/:code/items', (req, res) => {
    try {
      const parsed = z
        .object({
          member_name: z.string().min(1).max(40),
          dish_id: z.string().min(1),
          quantity: z.number().int().min(1).max(25).optional().default(1),
        })
        .parse(req.body);
      res.status(201).json(addGroupOrderItem(db, String(req.params.code), parsed));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/group-orders/:code/items/:itemId', (req, res) => {
    try {
      res.json(removeGroupOrderItem(db, String(req.params.code), String(req.params.itemId)));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/group-orders/:code/checkout', requireAuth, (req, res) => {
    try {
      const parsed = z
        .object({
          enforce_host_guardrails: z.boolean().optional().default(true),
        })
        .parse(req.body ?? {});
      res.json(checkoutGroupOrderToCart(db, req.user!, String(req.params.code), parsed));
    } catch (err) {
      sendError(res, err);
    }
  });

  // Remote Streamable HTTP MCP endpoint
  app.all('/mcp', async (req, res) => {
    await handleMcpHttpRequest(db, req, res);
  });

  // Streaming Genie chat endpoint (NDJSON events: text, tool_call, tool_result, cart, done, error)
  app.post('/api/chat', requireAuth, async (req, res) => {
    const user = req.user!;
    const bodySchema = z.object({
      messages: z
        .array(
          z.object({
            role: z.enum(['user', 'assistant']),
            content: z.string(),
          }),
        )
        .min(1),
    });

    let messages: ModelMessage[];
    try {
      messages = bodySchema.parse(req.body).messages;
    } catch (err) {
      sendError(res, err);
      return;
    }

    if (!hasAnyConfiguredLlmKey()) {
      res.status(503).json({
        error:
          'No LLM API key configured. Paste GOOGLE_GENERATIVE_AI_API_KEY (or GROQ_API_KEY) into .env and restart the server.',
      });
      return;
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const emit = (event: Record<string, unknown>) => {
      res.write(`${JSON.stringify(event)}\n`);
    };

    const runWithModel = async (resolved: ReturnType<typeof getPrimaryModel>) => {
      emit({ type: 'meta', provider: resolved.provider, model: resolved.modelId });
      const ctx = await getContextualSuggestions(db, user);
      const result = streamText({
        model: resolved.model,
        system: buildGenieSystemPrompt(db, user, {
          local_time_ist: ctx.local_time_ist,
          meal_label: ctx.meal_label,
          weather_condition: ctx.weather.condition,
          temperature_c: ctx.weather.temperature_c,
          headline: ctx.headline,
        }),
        messages,
        tools: createGenieTools(db, user),
        stopWhen: stepCountIs(8),
      });

      let emittedText = false;
      for await (const part of result.fullStream) {
        if (part.type === 'text-delta') {
          if (part.text) emittedText = true;
          emit({ type: 'text', delta: part.text });
        } else if (part.type === 'tool-call') {
          emit({
            type: 'tool_call',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            args: part.input,
          });
        } else if (part.type === 'tool-result') {
          emit({
            type: 'tool_result',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            result: part.output,
          });
        }
      }

      if (!emittedText) {
        emit({
          type: 'text',
          delta:
            "I couldn't find an exact match for everything you asked for in your city right now. Try specifying one of the available cuisines shown in the tool results above, or ask me what's open in your city!",
        });
      }

      emit({ type: 'cart', cart: viewCart(db, user) });
      emit({ type: 'done' });
    };

    try {
      const primary = getPrimaryModel();
      try {
        await runWithModel(primary);
      } catch (primaryErr) {
        const fallback = getFallbackModel();
        if (fallback) {
          emit({
            type: 'meta',
            notice: `Primary model failed (${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}); retrying on fallback ${fallback.provider}/${fallback.modelId}`,
          });
          await runWithModel(fallback);
        } else {
          throw primaryErr;
        }
      }
    } catch (err) {
      emit({
        type: 'error',
        error: err instanceof Error ? err.message : 'Genie chat failed',
      });
    } finally {
      res.end();
    }
  });

  // Static Genie web UI
  app.use(express.static(path.resolve(process.cwd(), 'public')));

  return app;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(process.cwd(), 'src', 'server.ts').toLowerCase();
const isDistMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(process.cwd(), 'dist', 'server.js').toLowerCase();

if (isMain || isDistMain) {
  const port = Number(process.env.PORT ?? 3000);
  const app = createApp();
  app.listen(port, () => {
    console.log(`Twiggy Genie server running at http://localhost:${port}`);
    console.log(`MCP endpoint (Streamable HTTP): http://localhost:${port}/mcp`);
    console.log(`Eval token endpoint: POST http://localhost:${port}/api/eval/token`);
  });
}
