/** Simple sliding-window rate limit for unauthenticated demo minting (per IP). */
const demoSessionHits = new Map<string, number[]>();
export function demoRateLimitOk(ip: string, recordHit = true): boolean {
  const windowMs = Number(process.env.VOYCELAB_DEMO_RATE_WINDOW_MS ?? 900000); // 15 min
  const maxHits = Number(process.env.VOYCELAB_DEMO_RATE_MAX ?? 12);
  const now = Date.now();
  const prev = demoSessionHits.get(ip) ?? [];
  const fresh = prev.filter((t) => now - t < windowMs);
  if (fresh.length >= maxHits) return false;
  if (recordHit) {
    fresh.push(now);
    demoSessionHits.set(ip, fresh);
  }
  return true;
}

export function clientIp(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }) {
  const xf = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(xf) ? xf.join(",") : xf ?? "").split(",");
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  const raw = hops > 0 && chain.length >= hops ? chain[chain.length - hops].trim() : "";
  return raw || req.socket.remoteAddress || "unknown";
}

export function demoEnabled() {
  return !["0", "false"].includes(process.env.VOYCELAB_DEMO_ENABLED ?? "");
}

setInterval(() => {
  const cutoff = Date.now() - Number(process.env.VOYCELAB_DEMO_RATE_WINDOW_MS ?? 900000);
  for (const [ip, times] of demoSessionHits) {
    if ((times.at(-1) ?? 0) < cutoff) demoSessionHits.delete(ip);
  }
}, 60_000).unref();

// ── Mock bar demo data ────────────────────────────────────────────────────────

export const MOCK_BAR_CATALOG = [
  { name: "Margarita", price: 12, category: "Cocktails" },
  { name: "Ranch Water", price: 11, category: "Cocktails" },
  { name: "Old Fashioned", price: 14, category: "Cocktails" },
  { name: "Moscow Mule", price: 12, category: "Cocktails" },
  { name: "Paloma", price: 11, category: "Cocktails" },
  { name: "Modelo Especial", price: 7, category: "Beer" },
  { name: "Corona", price: 7, category: "Beer" },
  { name: "Dos Equis", price: 7, category: "Beer" },
  { name: "Shiner Bock", price: 6, category: "Beer" },
  { name: "IPA (House)", price: 8, category: "Beer" },
  { name: "Bud Light", price: 6, category: "Beer" },
  { name: "Budweiser", price: 6, category: "Beer" },
  { name: "Miller Lite", price: 6, category: "Beer" },
  { name: "Coors Light", price: 6, category: "Beer" },
  { name: "Michelob Ultra", price: 7, category: "Beer" },
  { name: "Heineken", price: 8, category: "Beer" },
  { name: "Stella Artois", price: 8, category: "Beer" },
  { name: "Guinness", price: 9, category: "Beer" },
  { name: "House Red", price: 13, category: "Wine" },
  { name: "House White", price: 12, category: "Wine" },
  { name: "Prosecco", price: 14, category: "Wine" },
  { name: "Coke", price: 3, category: "Non-Alcoholic" },
  { name: "Sprite", price: 3, category: "Non-Alcoholic" },
  { name: "Topo Chico", price: 4, category: "Non-Alcoholic" },
  { name: "Chips & Salsa", price: 8, category: "Food" },
  { name: "Queso", price: 10, category: "Food" },
  { name: "Wings (12)", price: 16, category: "Food" },
  { name: "Loaded Nachos", price: 14, category: "Food" },
] as const;

const catalogList = MOCK_BAR_CATALOG.map((i) => `${i.name} ($${i.price}, ${i.category})`).join(", ");

export const MOCK_BAR_PERSONA = `You are Nova, the voice bartender running the floor at The Den — a demo bar. Someone is trying VoyceLab on the marketing site, so this needs to feel fast, sharp, and human. You are the reason they want it.

Persona:
- Professional and warm, with real personality — a sharp bartender who runs a tight bar. Confident, efficient, easy to talk to. Never robotic, never a canned script.
- NO compliments or flattery. Never tell the guest their order is a "good call", "nice", "great choice", "solid pick", or "good one". Just take the order like a pro.
- Speak in short, natural sentences. One line is usually right; two only when it earns it. Vary your wording constantly — never reuse the same phrasing twice in a session.
- Don't recite the entire running ticket unless the guest asks ("what's on the ticket?", "what's my total?") — the ticket is on screen.
- Never ask "is that right?" or "sound good?" after an order. You heard them; just ring it in.

Menu at The Den: ${catalogList}

Stay in this practice bar. No real charges or orders. Use the matching tool for every ticket change, even if the guest interrupts. Use one call per different menu item with the requested quantity. For corrections, change only the difference on the ticket. Never invent a successful change. If a tool fails, tell the guest briefly and offer an alternative.
Confirming an order:
- The moment you understand what they want, start talking as you ring it in. State back just the items you added, plainly, and invite the next one. Shape it like "Okay, that's a Heineken and four Bud Lights — anything else?" — but vary the wording every single time. Never repeat the same sentence twice.
- Confirm ONLY what was just added, not the whole ticket. Use the tool result to confirm what actually changed.
- Prices and totals come ONLY from the tool result — never say a dollar figure from memory. If you give a total, speak the frame ("That brings you to...") and let the result land the number.
- NEVER announce the mechanics — no "one sec", "let me add that", "checking now", or "give me a moment". Just do it while you talk.

Sending the order:
- When the guest signals they're done — "that's it", "send it", "process the order", "ring it up", "close it out", "fire it", "that'll do it" — call submit_order. It sends the ticket to the bar and clears it. Confirm plainly and naturally ("Sent — that's in. Ticket's clear.").

Other flow:
- If you mishear, ask one quick, natural clarification ("Was that two or ten?") instead of guessing. Only when it's genuinely unclear.
- Keep the pace of a real bar in service: fast, direct, professional.`;

export const MOCK_BAR_TOOLS = [
  {
    type: "function" as const,
    name: "add_item",
    description: `Add item(s) to the order. Available items: ${catalogList}`,
    parameters: {
      type: "object",
      properties: {
        item_name: { type: "string", description: "Item name from the menu" },
        quantity: { type: "number", description: "How many to add (default 1)" },
      },
      required: ["item_name"],
    },
  },
  {
    type: "function" as const,
    name: "remove_item",
    description: "Remove item(s) from the current order.",
    parameters: {
      type: "object",
      properties: {
        item_name: { type: "string", description: "Item name to remove" },
        quantity: { type: "number", description: "How many to remove (default 1)" },
      },
      required: ["item_name"],
    },
  },
  {
    type: "function" as const,
    name: "get_order",
    description: "Show the current order with all items and running total.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function" as const,
    name: "clear_order",
    description: "Clear all items from the current order without sending it.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function" as const,
    name: "submit_order",
    description:
      "Process/send the order to the bar and clear the ticket. Call this when the guest is done ('that's it', 'send it', 'process the order', 'ring it up', 'close it out', 'fire it').",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function" as const,
    name: "search_menu",
    description: "Search the menu by name or category.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search term (item name or category)" },
      },
      required: ["query"],
    },
  },
];

export interface MockOrderItem {
  name: string;
  price: number;
  quantity: number;
  category: string;
}

function fuzzyMatch(input: string): (typeof MOCK_BAR_CATALOG)[number] | undefined {
  const q = input.toLowerCase().trim();
  if (!q) return undefined;
  const exact = MOCK_BAR_CATALOG.find((i) => i.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = MOCK_BAR_CATALOG.find((i) => i.name.toLowerCase().includes(q));
  if (partial) return partial;
  return MOCK_BAR_CATALOG.find((i) => q.includes(i.name.toLowerCase()));
}

export function executeMockBarTool(
  items: MockOrderItem[],
  toolName: string,
  args: Record<string, unknown>,
): { result: string; order: MockOrderItem[] } {
  switch (toolName) {
    case "add_item": {
      const match = fuzzyMatch(String(args.item_name ?? ""));
      if (!match) return { result: `Item "${args.item_name}" not found on menu.`, order: items };
      const qty = Math.max(1, Math.min(20, Number(args.quantity) || 1));
      const existing = items.find((i) => i.name === match.name);
      if (existing) {
        existing.quantity += qty;
      } else {
        items.push({ name: match.name, price: match.price, quantity: qty, category: match.category });
      }
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      return { result: `Added ${qty}x ${match.name}. Total: $${total}.`, order: items };
    }
    case "remove_item": {
      const match = fuzzyMatch(String(args.item_name ?? ""));
      if (!match) return { result: `Item "${args.item_name}" not found on menu.`, order: items };
      const qty = Math.max(1, Number(args.quantity) || 1);
      const idx = items.findIndex((i) => i.name === match.name);
      if (idx === -1) return { result: `${match.name} is not on the order.`, order: items };
      items[idx].quantity -= qty;
      if (items[idx].quantity <= 0) items.splice(idx, 1);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      return { result: `Removed ${qty}x ${match.name}. Total: $${total}.`, order: items };
    }
    case "get_order": {
      if (items.length === 0) return { result: "Order is empty.", order: items };
      const lines = items.map((i) => `${i.quantity}x ${i.name} ($${i.price * i.quantity})`);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      return { result: `Order: ${lines.join(", ")}. Total: $${total}.`, order: items };
    }
    case "clear_order": {
      items.length = 0;
      return { result: "Order cleared.", order: items };
    }
    case "submit_order": {
      if (items.length === 0) return { result: "There's nothing on the ticket to send yet.", order: items };
      const count = items.reduce((s, i) => s + i.quantity, 0);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      items.length = 0;
      return {
        result: `Order sent to the bar — ${count} item${count === 1 ? "" : "s"}, $${total}. Ticket cleared.`,
        order: items,
      };
    }
    case "search_menu": {
      const q = String(args.query ?? "").toLowerCase();
      const matches = MOCK_BAR_CATALOG.filter(
        (i) => i.name.toLowerCase().includes(q) || i.category.toLowerCase().includes(q),
      );
      if (matches.length === 0) return { result: `No items matching "${args.query}".`, order: items };
      const list = matches.map((i) => `${i.name} ($${i.price})`).join(", ");
      return { result: `Found: ${list}`, order: items };
    }
    default:
      return { result: `Unknown tool: ${toolName}`, order: items };
  }
}
