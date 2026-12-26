import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resetDbForTests, closeDb } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server.js';

async function postJson(url: string, body: unknown, token?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

function parseMcpResponse(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLine = trimmed
    .split('\n')
    .find((line) => line.startsWith('data: '));
  if (!dataLine) throw new Error(`Unexpected MCP response: ${text}`);
  return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
}

describe('HTTP /api/eval/token & /mcp Contract', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const db = resetDbForTests(':memory:');
    seedDatabase(db);
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
  });

  it('mints a bearer token via POST /api/eval/token and rejects unauthenticated /mcp', async () => {
    const unauth = await postJson(`${baseUrl}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(unauth.status).toBe(401);

    const tokenRes = await postJson(`${baseUrl}/api/eval/token`, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 350,
    });
    expect(tokenRes.status).toBe(201);
    const { token } = JSON.parse(tokenRes.text) as { token: string };
    expect(typeof token).toBe('string');

    // List all 8 required MCP tools
    const listRes = await postJson(
      `${baseUrl}/mcp`,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      token,
    );
    expect(listRes.status).toBe(200);
    const parsed = parseMcpResponse(listRes.text);
    const toolList = (parsed.result as {
      tools: Array<{ name: string; inputSchema?: object; outputSchema?: object }>;
    }).tools;
    const tools = toolList.map((t) => t.name);
    for (const required of [
      'search_restaurants',
      'get_menu',
      'add_to_cart',
      'view_cart',
      'preview_order',
      'place_order',
      'track_order',
      'cancel_order',
    ]) {
      expect(tools).toContain(required);
      const entry = toolList.find((t) => t.name === required);
      expect(entry?.inputSchema).toBeDefined();
      expect(entry?.outputSchema).toBeDefined();
    }

    // Call get_menu on R001 and add_to_cart on D0001
    const menuRes = await postJson(
      `${baseUrl}/mcp`,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_menu', arguments: { restaurant_id: 'R001' } },
      },
      token,
    );
    expect(menuRes.status).toBe(200);
    const menuData = parseMcpResponse(menuRes.text) as {
      result: { structuredContent: { restaurant: { id: string } } };
    };
    expect(menuData.result.structuredContent.restaurant.id).toBe('R001');

    const addRes = await postJson(
      `${baseUrl}/mcp`,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } },
      },
      token,
    );
    expect(addRes.status).toBe(200);
    const addData = parseMcpResponse(addRes.text) as {
      result: { structuredContent: { cart: { item_count: number } } };
    };
    expect(addData.result.structuredContent.cart.item_count).toBe(1);
  });
});
