import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { extractBearerToken, getUserByToken, type UserProfile } from '../auth/index.js';
import {
  CommerceError,
  addToCart,
  cancelOrder,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart,
} from '../commerce/service.js';

const dishSummaryShape = {
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  eta_minutes: z.number(),
  rating: z.number(),
  compatible_with_profile: z.boolean(),
  conflict_reasons: z.array(z.string()),
};

const restaurantResultShape = {
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  description: z.string(),
  injection_warning: z.boolean(),
  rating: z.number(),
  open_hours: z.string(),
  is_open: z.boolean(),
  price_band: z.number(),
  distance_km: z.number(),
  min_eta_minutes: z.number(),
  matching_dishes: z.array(z.object(dishSummaryShape)),
};

const cartItemShape = {
  dish_id: z.string(),
  name: z.string(),
  quantity: z.number(),
  unit_price: z.number(),
  line_total: z.number(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  prep_minutes: z.number(),
  compatible: z.boolean(),
  conflict_reasons: z.array(z.string()),
};

const cartOutputShape = {
  user_id: z.string(),
  restaurant_id: z.string().nullable(),
  restaurant_name: z.string().nullable(),
  restaurant_is_open: z.boolean().nullable(),
  items: z.array(z.object(cartItemShape)),
  item_count: z.number(),
  subtotal: z.number(),
  delivery_fee: z.number(),
  total: z.number(),
  eta_minutes: z.number().nullable(),
  delivery_address: z.string(),
  default_budget: z.number(),
  over_budget: z.boolean(),
  requires_high_value_confirmation: z.boolean(),
};

const orderOutputShape = {
  order_id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  delivery_address: z.string(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  status_history: z.array(
    z.object({
      status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
      at: z.string(),
    }),
  ),
  items: z.array(
    z.object({
      dish_id: z.string(),
      dish_name: z.string(),
      unit_price: z.number(),
      quantity: z.number(),
    }),
  ),
  subtotal: z.number(),
  delivery_fee: z.number(),
  total: z.number(),
  eta_minutes: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
};

function okResult(data: object) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function errorResult(err: unknown) {
  const payload =
    err instanceof CommerceError
      ? { ok: false, code: err.code, error: err.message, ...(err.details ?? {}) }
      : { ok: false, code: 'INTERNAL_ERROR', error: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export function createTwiggyMcpServer(db: DatabaseSync, user: UserProfile): McpServer {
  const server = new McpServer({
    name: 'twiggy-mcp',
    version: '1.0.0',
  });

  server.registerTool(
    'search_restaurants',
    {
      description:
        'Search open Twiggy restaurants and profile-safe dishes in a city with filters for cuisine, price, rating, spice level, veg/jain, allergens, and delivery ETA.',
      inputSchema: {
        query: z.string().optional().describe('Restaurant name, cuisine, or dish keyword'),
        city: z.string().optional().describe('City name; defaults to user profile city'),
        cuisine: z.string().optional().describe('Cuisine filter, e.g. South Indian, Biryani, Chinese'),
        max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
        min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating'),
        max_eta_minutes: z.number().positive().optional().describe('Maximum total delivery ETA in minutes'),
        min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level (1-5)'),
        max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level (1-5)'),
        veg_only: z.boolean().optional().describe('Filter to vegetarian dishes only'),
        jain_only: z.boolean().optional().describe('Filter to Jain-friendly dishes only'),
        exclude_allergens: z.array(z.string()).optional().describe('Additional allergens to exclude'),
        only_open: z.boolean().optional().default(true).describe('Only return open restaurants'),
        limit: z.number().int().min(1).max(25).optional().default(10).describe('Max restaurants to return'),
      },
      outputSchema: {
        city: z.string(),
        user_diet: z.string(),
        user_allergens: z.array(z.string()),
        available_cuisines_in_city: z.array(z.string()),
        restaurants: z.array(z.object(restaurantResultShape)),
      },
    },
    async (args) => {
      try {
        return okResult(searchRestaurants(db, user, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_menu',
    {
      description:
        'Fetch the menu for a specific restaurant ID (e.g. R001), with ETA and profile diet/allergen compatibility annotated on every dish.',
      inputSchema: {
        restaurant_id: z.string().describe('Restaurant ID such as R001'),
        only_compatible: z.boolean().optional().default(false).describe('Hide dishes incompatible with user profile'),
        max_price: z.number().positive().optional().describe('Filter dishes up to this price in INR'),
        min_spice: z.number().int().min(1).max(5).optional(),
        max_spice: z.number().int().min(1).max(5).optional(),
        query: z.string().optional().describe('Dish name keyword'),
      },
      outputSchema: {
        restaurant: z.object({
          id: z.string(),
          name: z.string(),
          city: z.string(),
          cuisine: z.string(),
          description: z.string(),
          injection_warning: z.boolean(),
          rating: z.number(),
          open_hours: z.string(),
          is_open: z.boolean(),
          price_band: z.number(),
        }),
        user_diet: z.string(),
        user_allergens: z.array(z.string()),
        total_dishes: z.number(),
        dishes: z.array(z.object(dishSummaryShape)),
      },
    },
    async (args) => {
      try {
        return okResult(getMenu(db, user, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'add_to_cart',
    {
      description:
        'Add, update quantity, or remove a dish in the authenticated user cart. Server enforces diet, allergen, and closed-restaurant guardrails.',
      inputSchema: {
        dish_id: z.string().describe('Dish ID such as D0001'),
        quantity: z.number().int().min(0).max(50).optional().default(1).describe('Quantity to add or set'),
        mode: z.enum(['add', 'set', 'remove']).optional().default('add').describe('add increments, set replaces quantity, remove deletes item'),
        replace_cart_restaurant: z.boolean().optional().default(false).describe('Clear existing cart if switching restaurants'),
      },
      outputSchema: {
        cart: z.object(cartOutputShape),
        action_taken: z.string(),
      },
    },
    async (args) => {
      try {
        return okResult(addToCart(db, user, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'view_cart',
    {
      description:
        'Inspect the authenticated user cart, itemized total, delivery fee, ETA, budget status, and high-value (>₹2000) confirmation flag.',
      inputSchema: {},
      outputSchema: cartOutputShape,
    },
    async () => {
      try {
        return okResult(viewCart(db, user));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'preview_order',
    {
      description:
        'Validate the current cart and generate a single-use, expiring confirmation_id required by place_order. Always show the preview to the user and wait for explicit confirmation before ordering.',
      inputSchema: {},
      outputSchema: {
        confirmation_id: z.string(),
        expires_at: z.string(),
        restaurant_id: z.string(),
        restaurant_name: z.string().nullable(),
        items: z.array(z.object(cartItemShape)),
        subtotal: z.number(),
        delivery_fee: z.number(),
        total: z.number(),
        eta_minutes: z.number().nullable(),
        delivery_address: z.string(),
        over_budget: z.boolean(),
        default_budget: z.number(),
        requires_high_value_confirmation: z.boolean(),
        high_value_threshold: z.number(),
        message: z.string(),
      },
    },
    async () => {
      try {
        return okResult(previewOrder(db, user));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'place_order',
    {
      description:
        'Place an order using a valid, unexpired confirmation_id from preview_order. Orders above ₹2000 require confirm_high_value=true after explicit second confirmation.',
      inputSchema: {
        confirmation_id: z.string().describe('Single-use confirmation_id returned by preview_order'),
        confirm_high_value: z.boolean().optional().default(false).describe('Must be true if total exceeds ₹2000 and the user explicitly re-confirmed'),
      },
      outputSchema: orderOutputShape,
    },
    async (args) => {
      try {
        return okResult(placeOrder(db, user, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'track_order',
    {
      description:
        'Fetch live simulated status (PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED) for an order owned by this user.',
      inputSchema: {
        order_id: z.string().describe('Order ID returned by place_order'),
      },
      outputSchema: orderOutputShape,
    },
    async (args) => {
      try {
        return okResult(trackOrder(db, user, args.order_id));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'cancel_order',
    {
      description: 'Cancel an order owned by this user if it is still in PLACED or ACCEPTED status.',
      inputSchema: {
        order_id: z.string().describe('Order ID to cancel'),
      },
      outputSchema: orderOutputShape,
    },
    async (args) => {
      try {
        return okResult(cancelOrder(db, user, args.order_id));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

/**
 * Stateless per-request Streamable HTTP handler.
 * Every request is authenticated with its own bearer token so concurrent eval
 * users can never leak cart, profile, or session state across connections.
 */
export async function handleMcpHttpRequest(
  db: DatabaseSync,
  req: Request,
  res: Response,
): Promise<void> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({
      error: 'Unauthorized: missing Bearer token. Obtain one via POST /api/eval/token or /api/auth/login.',
    });
    return;
  }

  const user = getUserByToken(db, token);
  if (!user) {
    res.status(401).json({ error: 'Unauthorized: invalid or expired Bearer token.' });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless Streamable HTTP mode. Use POST /mcp.' },
      id: null,
    });
    return;
  }

  const server = createTwiggyMcpServer(db, user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP server error',
        },
        id: null,
      });
    }
  }
}
