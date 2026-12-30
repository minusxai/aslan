import type { AslanToolDefinition } from "@aslan/consumer";

export const ALLOWED_THEMES = ["slate", "amber", "forest", "paper", "midnight"] as const;
export type PageTheme = (typeof ALLOWED_THEMES)[number];

export const ALLOWED_WIDGET_KINDS = ["clock", "status", "quote", "counter"] as const;
export type PageWidgetKind = (typeof ALLOWED_WIDGET_KINDS)[number];

export const MAX_CARDS = 8;
export const MAX_WIDGETS = 4;

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const THEME_DEFAULT_ACCENTS: Record<PageTheme, string> = {
  slate: "#364dea",
  amber: "#f59e0b",
  forest: "#10b981",
  paper: "#c2410c",
  midnight: "#818cf8",
};

export interface PageCard {
  id: string;
  tag: string;
  title: string;
  body: string;
  metric?: string;
}

export interface PageWidget {
  id: string;
  kind: PageWidgetKind;
  label: string;
  value: string;
}

export interface PageState {
  theme: PageTheme;
  badge: string;
  heroTitle: string;
  heroSubtitle: string;
  accentColor: string;
  cards: PageCard[];
  widgets: PageWidget[];
  revision: number;
}

// Rejects raw HTML tags, script/style injections, javascript:/data: URIs, and inline event handlers.
const UNSAFE_HTML_RE =
  /<\s*\/?\s*[a-zA-Z!?]|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]{2,}\s*=/i;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;

export function sanitizeText(
  value: unknown,
  fieldName: string,
  options: { maxLength: number; allowEmpty?: boolean } = { maxLength: 200 },
): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  const cleaned = value.replace(CONTROL_CHARS_RE, "").trim();
  if (!options.allowEmpty && cleaned.length === 0) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  if (cleaned.length > options.maxLength) {
    throw new Error(`${fieldName} exceeds maximum length of ${options.maxLength} characters.`);
  }
  if (UNSAFE_HTML_RE.test(cleaned)) {
    throw new Error(`${fieldName} contains disallowed HTML or script content.`);
  }
  return cleaned;
}

export function validateTheme(value: unknown): PageTheme {
  if (typeof value !== "string" || !(ALLOWED_THEMES as readonly string[]).includes(value)) {
    throw new Error(`Invalid theme. Must be one of: ${ALLOWED_THEMES.join(", ")}.`);
  }
  return value as PageTheme;
}

export function validateAccentColor(value: unknown): string {
  if (typeof value !== "string" || !HEX_COLOR_RE.test(value.trim())) {
    throw new Error("Invalid accentColor. Must be a 6-digit hex color like #f59e0b.");
  }
  return value.trim().toLowerCase();
}

export function validateWidgetKind(value: unknown): PageWidgetKind {
  if (typeof value !== "string" || !(ALLOWED_WIDGET_KINDS as readonly string[]).includes(value)) {
    throw new Error(`Invalid widget kind. Must be one of: ${ALLOWED_WIDGET_KINDS.join(", ")}.`);
  }
  return value as PageWidgetKind;
}

function sanitizeId(value: unknown, fallbackPrefix: string, index: number): string {
  if (value === undefined || value === null || value === "") {
    return `${fallbackPrefix}-${Date.now().toString(36)}-${index}`;
  }
  if (typeof value !== "string") {
    throw new Error("id must be a string.");
  }
  const trimmed = value.trim();
  if (UNSAFE_HTML_RE.test(trimmed)) {
    throw new Error("id contains disallowed HTML or script content.");
  }
  const normalized = trimmed.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!normalized || !SAFE_ID_RE.test(normalized)) {
    throw new Error("id must contain only letters, digits, hyphens, or underscores.");
  }
  return normalized;
}

export function sanitizeCard(raw: unknown, index = 0): PageCard {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`cards[${index}] must be an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const id = sanitizeId(obj.id, "card", index);
  const tag = sanitizeText(obj.tag, `cards[${index}].tag`, { maxLength: 32 });
  const title = sanitizeText(obj.title, `cards[${index}].title`, { maxLength: 90 });
  const body = sanitizeText(obj.body, `cards[${index}].body`, { maxLength: 320 });
  const card: PageCard = { id, tag, title, body };
  if (obj.metric !== undefined && obj.metric !== null && obj.metric !== "") {
    card.metric = sanitizeText(obj.metric, `cards[${index}].metric`, { maxLength: 40 });
  }
  return card;
}

export function sanitizeWidget(raw: unknown, index = 0): PageWidget {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("widget must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const kind = validateWidgetKind(obj.kind);
  const id = sanitizeId(obj.id, kind, index);
  const label = sanitizeText(obj.label, "widget.label", { maxLength: 48 });
  const rawValue =
    obj.value === undefined || obj.value === null || obj.value === ""
      ? kind === "clock"
        ? "Local Time"
        : ""
      : obj.value;
  const value = sanitizeText(rawValue, "widget.value", {
    maxLength: 180,
    allowEmpty: kind === "clock",
  });
  return { id, kind, label, value };
}

export function defaultPageState(revision = 1): PageState {
  return {
    theme: "slate",
    badge: "Aslan playground",
    heroTitle: "What can an agent change?",
    heroSubtitle:
      "Ask your agent to change the theme, rewrite this headline or add a live clock. See each tool call in the Wire Inspector.",
    accentColor: THEME_DEFAULT_ACCENTS.slate,
    widgets: [
      {
        id: "sandbox-status",
        kind: "status",
        label: "Default pairing mode",
        value: "Safe Mode · tools_only",
      },
      {
        id: "open-ports",
        kind: "counter",
        label: "Public Inbound Ports",
        value: "0",
      },
    ],
    cards: [
      {
        id: "outbound-wss",
        tag: "TRANSPORT",
        title: "Outbound-Only WSS",
        body: "Your local Rust daemon dials out over authenticated WebSockets with Ed25519 challenge-response. No tunnels, no port forwarding, and provider keys never leave your laptop.",
        metric: "Ed25519",
      },
      {
        id: "lean4-kernel",
        tag: "VERIFIED",
        title: "Lean 4 Policy Kernel",
        body: "Every authorization decision passes through a pure Rust policy kernel translated via Charon + Aeneas into machine-checked Lean 4 proofs.",
        metric: "Verified",
      },
      {
        id: "typed-tools",
        tag: "CAPABILITIES",
        title: "Structured Consumer Tools",
        body: "Web apps expose typed read/write tools with strict JSON schemas. Your agent can switch themes, rewrite copy, and add widgets without ever injecting raw HTML.",
        metric: "6 tools",
      },
    ],
    revision,
  };
}

function cloneState(state: PageState): PageState {
  return {
    ...state,
    cards: state.cards.map((c) => ({ ...c })),
    widgets: state.widgets.map((w) => ({ ...w })),
  };
}

export class PageStateManager {
  private state: PageState;
  private readonly onChange?: (state: PageState) => void;

  constructor(onChange?: (state: PageState) => void) {
    this.state = defaultPageState(1);
    this.onChange = onChange;
  }

  getState(): PageState {
    return cloneState(this.state);
  }

  private commit(next: PageState): PageState {
    this.state = next;
    const snapshot = cloneState(next);
    this.onChange?.(snapshot);
    return snapshot;
  }

  setTheme(input: { theme: unknown; accentColor?: unknown }): PageState {
    const theme = validateTheme(input.theme);
    const accentColor =
      input.accentColor !== undefined && input.accentColor !== null && input.accentColor !== ""
        ? validateAccentColor(input.accentColor)
        : THEME_DEFAULT_ACCENTS[theme];
    return this.commit({
      ...this.state,
      theme,
      accentColor,
      revision: this.state.revision + 1,
    });
  }

  setHero(input: { badge?: unknown; heroTitle?: unknown; heroSubtitle?: unknown }): PageState {
    const hasBadge = input.badge !== undefined;
    const hasTitle = input.heroTitle !== undefined;
    const hasSubtitle = input.heroSubtitle !== undefined;
    if (!hasBadge && !hasTitle && !hasSubtitle) {
      throw new Error("Provide at least one of badge, heroTitle, or heroSubtitle.");
    }
    const badge = hasBadge ? sanitizeText(input.badge, "badge", { maxLength: 64 }) : this.state.badge;
    const heroTitle = hasTitle
      ? sanitizeText(input.heroTitle, "heroTitle", { maxLength: 120 })
      : this.state.heroTitle;
    const heroSubtitle = hasSubtitle
      ? sanitizeText(input.heroSubtitle, "heroSubtitle", { maxLength: 360 })
      : this.state.heroSubtitle;

    return this.commit({
      ...this.state,
      badge,
      heroTitle,
      heroSubtitle,
      revision: this.state.revision + 1,
    });
  }

  setCards(input: { cards: unknown; mode?: unknown }): PageState {
    if (!Array.isArray(input.cards)) {
      throw new Error("cards must be an array of structured card objects.");
    }
    const mode = input.mode === undefined ? "replace" : input.mode;
    if (mode !== "replace" && mode !== "append") {
      throw new Error('mode must be "replace" or "append".');
    }
    if (input.cards.length > MAX_CARDS) {
      throw new Error(`Maximum ${MAX_CARDS} cards allowed.`);
    }
    const sanitized = input.cards.map((raw, i) => sanitizeCard(raw, i));
    const nextCards = mode === "append" ? [...this.state.cards, ...sanitized] : sanitized;
    if (nextCards.length > MAX_CARDS) {
      throw new Error(`Total cards cannot exceed ${MAX_CARDS}.`);
    }
    return this.commit({
      ...this.state,
      cards: nextCards,
      revision: this.state.revision + 1,
    });
  }

  addWidget(input: Record<string, unknown>): PageState {
    const widget = sanitizeWidget(input, this.state.widgets.length);
    const existingIndex = this.state.widgets.findIndex((w) => w.id === widget.id);
    const nextWidgets = [...this.state.widgets];
    if (existingIndex >= 0) {
      nextWidgets[existingIndex] = widget;
    } else {
      nextWidgets.push(widget);
      while (nextWidgets.length > MAX_WIDGETS) {
        nextWidgets.shift();
      }
    }
    return this.commit({
      ...this.state,
      widgets: nextWidgets,
      revision: this.state.revision + 1,
    });
  }

  reset(): PageState {
    return this.commit(defaultPageState(this.state.revision + 1));
  }

  createConsumerTools(): AslanToolDefinition[] {
    return [
      {
        name: "page_get_state",
        description: "Read the current structured JSON state of the Aslan home page (theme, hero, widgets, cards, revision).",
        access: "read",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: () => this.getState(),
      },
      {
        name: "page_set_theme",
        description: "Change the home page visual theme and optional 6-digit hex accent color.",
        access: "write",
        inputSchema: {
          type: "object",
          properties: {
            theme: {
              type: "string",
              enum: [...ALLOWED_THEMES],
              description: "Visual theme name.",
            },
            accentColor: {
              type: "string",
              pattern: "^#[0-9a-fA-F]{6}$",
              description: "Optional 6-digit hex accent color (e.g. #f59e0b).",
            },
          },
          required: ["theme"],
          additionalProperties: false,
        },
        handler: (args) => this.setTheme({ theme: args.theme, accentColor: args.accentColor }),
      },
      {
        name: "page_set_hero",
        description: "Update the home page hero badge, headline, and/or subtitle (plain text only, no HTML).",
        access: "write",
        inputSchema: {
          type: "object",
          properties: {
            badge: { type: "string", maxLength: 64, description: "Short uppercase eyebrow badge." },
            heroTitle: { type: "string", maxLength: 120, description: "Main hero headline." },
            heroSubtitle: { type: "string", maxLength: 360, description: "Hero supporting subtitle." },
          },
          additionalProperties: false,
        },
        handler: (args) =>
          this.setHero({
            badge: args.badge,
            heroTitle: args.heroTitle,
            heroSubtitle: args.heroSubtitle,
          }),
      },
      {
        name: "page_set_cards",
        description: `Replace or append structured feature cards on the home page (max ${MAX_CARDS} cards, plain text only).`,
        access: "write",
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["replace", "append"],
              description: 'Whether to "replace" all cards (default) or "append" new cards.',
            },
            cards: {
              type: "array",
              maxItems: MAX_CARDS,
              items: {
                type: "object",
                properties: {
                  id: { type: "string", maxLength: 48 },
                  tag: { type: "string", maxLength: 32 },
                  title: { type: "string", maxLength: 90 },
                  body: { type: "string", maxLength: 320 },
                  metric: { type: "string", maxLength: 40 },
                },
                required: ["tag", "title", "body"],
                additionalProperties: false,
              },
            },
          },
          required: ["cards"],
          additionalProperties: false,
        },
        handler: (args) => this.setCards({ cards: args.cards, mode: args.mode }),
      },
      {
        name: "page_add_widget",
        description: `Add or update a structured widget on the home page (max ${MAX_WIDGETS} widgets; clock widgets tick live in the browser).`,
        access: "write",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", maxLength: 48, description: "Optional stable widget identifier." },
            kind: {
              type: "string",
              enum: [...ALLOWED_WIDGET_KINDS],
              description: "Widget type: clock, status, quote, or counter.",
            },
            label: { type: "string", maxLength: 48, description: "Short widget label." },
            value: { type: "string", maxLength: 180, description: "Display text, metric, quote, or clock caption." },
          },
          required: ["kind", "label"],
          additionalProperties: false,
        },
        handler: (args) => this.addWidget(args),
      },
      {
        name: "page_reset",
        description: "Restore the home page theme, hero, widgets, and cards back to their default state.",
        access: "write",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: () => this.reset(),
      },
    ];
  }
}
