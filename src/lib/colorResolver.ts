import { ProductColor } from '../types/ecommerce';

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

const FASHION_COLOR_MAP: Record<string, string> = {
  // Blacks, Charcoals, Greys, Whites
  black: '#111111',
  'jet black': '#0A0A0A',
  'matte black': '#141414',
  obsidian: '#0F1115',
  onyx: '#1C1C1E',
  ebony: '#1A1A1A',
  kalo: '#111111',
  charcoal: '#3A3A3D',
  'charcoal grey': '#36393F',
  'charcoal gray': '#36393F',
  graphite: '#474A51',
  gunmetal: '#2C3539',
  anthracite: '#293133',
  slate: '#64748B',
  'slate grey': '#64748B',
  'slate gray': '#64748B',
  ash: '#B2B5B8',
  'ash grey': '#B2B5B8',
  'ash gray': '#B2B5B8',
  'heather grey': '#9CA3AF',
  'heather gray': '#9CA3AF',
  'melange grey': '#9CA3AF',
  'light grey': '#D1D5DB',
  'light gray': '#D1D5DB',
  'dark grey': '#4B5563',
  'dark gray': '#4B5563',
  grey: '#808080',
  gray: '#808080',
  silver: '#C0C0C0',
  smoke: '#73767A',
  steel: '#71797E',
  pewter: '#8E9299',
  white: '#F7F7F6',
  'pure white': '#FFFFFF',
  'snow white': '#FAFAFA',
  'off white': '#F5F2EB',
  'off-white': '#F5F2EB',
  offwhite: '#F5F2EB',
  ivory: '#FFFFF0',
  cream: '#FFFDD0',
  ecru: '#E6DFCE',
  bone: '#E3DAC9',
  milk: '#FDFFF5',
  sada: '#F7F7F6',
  vanilla: '#F3E5AB',

  // Neutrals, Earth Tones & Browns
  beige: '#D9C8B0',
  sand: '#C8B08E',
  sandstone: '#C8B08E',
  stone: '#B8B2A6',
  khaki: '#C3B091',
  camel: '#C19A6B',
  tan: '#D2B48C',
  taupe: '#8B8589',
  oatmeal: '#DFD3C3',
  champagne: '#F7E7CE',
  biscuit: '#E2C799',
  brown: '#78350F',
  'dark brown': '#4A2511',
  'light brown': '#A67B5B',
  badami: '#8B5A2B',
  chocolate: '#4E2A1E',
  espresso: '#3B2314',
  coffee: '#6F4E37',
  mocha: '#7B543E',
  caramel: '#B5651D',
  cognac: '#9A463D',
  chestnut: '#954535',
  cinnamon: '#9C5221',
  walnut: '#5C4033',
  bronze: '#CD7F32',
  copper: '#B87333',
  mahogany: '#4E2728',
  umber: '#635147',
  sienna: '#A0522D',

  // Blues
  navy: '#14213D',
  'navy blue': '#14213D',
  'midnight blue': '#191970',
  midnight: '#191970',
  'royal blue': '#1D4ED8',
  cobalt: '#0047AB',
  'cobalt blue': '#0047AB',
  denim: '#3B5998',
  indigo: '#4B0082',
  blue: '#2563EB',
  nil: '#2563EB',
  'sky blue': '#38BDF8',
  sky: '#38BDF8',
  'baby blue': '#89CFF0',
  'powder blue': '#B0E0E6',
  'ice blue': '#D6ECFA',
  'light blue': '#60A5FA',
  'dark blue': '#1E3A8A',
  'steel blue': '#4682B4',
  'slate blue': '#6A5ACD',
  'ocean blue': '#0077BE',
  'electric blue': '#2563EB',
  teal: '#0F766E',
  turquoise: '#14B8A6',
  cyan: '#06B6D4',
  aqua: '#22D3EE',
  petrol: '#164E63',
  'petrol blue': '#164E63',
  peacock: '#005F69',

  // Greens
  olive: '#4B5320',
  'olive green': '#556B2F',
  'army green': '#4B5320',
  'military green': '#4B5320',
  sage: '#9CAF88',
  'sage green': '#87AE73',
  mint: '#6EE7B7',
  'mint green': '#98FF98',
  pistachio: '#93C572',
  'forest green': '#1B4D3E',
  forest: '#1B4D3E',
  'bottle green': '#006A4E',
  emerald: '#059669',
  'emerald green': '#059669',
  'dark green': '#14532D',
  'hunter green': '#355E3B',
  'light green': '#86EFAC',
  moss: '#606C38',
  'moss green': '#606C38',
  lime: '#84CC16',
  green: '#16A34A',
  sobuj: '#16A34A',
  'sea green': '#2E8B57',
  jade: '#00A86B',
  pine: '#01796F',

  // Reds, Maroons, Pinks & Corals
  red: '#DC2626',
  lal: '#DC2626',
  crimson: '#991B1B',
  scarlet: '#EF4444',
  cherry: '#B91C1C',
  'cherry red': '#B91C1C',
  ruby: '#9B111E',
  'brick red': '#9E2A2B',
  maroon: '#800000',
  burgundy: '#6B1D2F',
  wine: '#722F37',
  'wine red': '#722F37',
  oxblood: '#4A0404',
  rust: '#B7410E',
  terracotta: '#E2725B',
  coral: '#FF7F50',
  salmon: '#FA8072',
  pink: '#EC4899',
  golapi: '#EC4899',
  'baby pink': '#FBCFE8',
  'light pink': '#F9A8D4',
  blush: '#F4ACB7',
  'dusty pink': '#D8A7B1',
  rose: '#E11D48',
  'dusty rose': '#C08081',
  'hot pink': '#DB2777',
  magenta: '#D946EF',
  fuchsia: '#C026D3',
  berry: '#9F1239',

  // Purples
  purple: '#7E22CE',
  beguni: '#7E22CE',
  violet: '#8B5CF6',
  lavender: '#C4B5FD',
  lilac: '#C8A2C8',
  plum: '#6D28D9',
  mauve: '#B784A7',
  grape: '#6F2DA8',
  amethyst: '#9966CC',
  eggplant: '#4B2840',

  // Yellows, Golds & Oranges
  yellow: '#EAB308',
  holud: '#EAB308',
  mustard: '#D4A017',
  gold: '#D4AF37',
  amber: '#F59E0B',
  lemon: '#FACC15',
  'pastel yellow': '#FEF08A',
  orange: '#EA580C',
  komola: '#EA580C',
  'burnt orange': '#CC5500',
  tangerine: '#F97316',
  peach: '#FDBA74',
  apricot: '#FBCEB1',
};

const BLACK_NAME_PATTERN = /\b(black|jet|obsidian|onyx|ebony|kalo|noir)\b/i;

function normalizeHex(raw: string): string | null {
  const trimmed = raw.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  if (trimmed.length === 4) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return trimmed.toUpperCase();
}

function resolveBrowserCssColor(candidate: string): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#010203';
    const sentinel = ctx.fillStyle;
    ctx.fillStyle = candidate;
    const computed = ctx.fillStyle;
    if (!computed) return null;
    if (computed === sentinel && candidate.toLowerCase() !== '#010203') {
      return null;
    }
    if (HEX_COLOR_RE.test(computed)) {
      return computed.toUpperCase();
    }
    const rgbMatch = computed.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (rgbMatch) {
      const toHex = (n: number) =>
        Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
      return `#${toHex(Number(rgbMatch[1]))}${toHex(Number(rgbMatch[2]))}${toHex(
        Number(rgbMatch[3])
      )}`.toUpperCase();
    }
    return null;
  } catch {
    return null;
  }
}

function adjustHexBrightness(hex: string, amount: number): string {
  const clean = normalizeHex(hex);
  if (!clean) return hex;
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  const mix = (channel: number) =>
    amount >= 0
      ? Math.round(channel + (255 - channel) * amount)
      : Math.round(channel * (1 + amount));
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(mix(r))}${toHex(mix(g))}${toHex(mix(b))}`.toUpperCase();
}

/**
 * Resolves a human color name (e.g. "Red", "Forest Green", "Navy Blue", "Olive", "#B91C1C")
 * into a displayable hex swatch string. Returns null if no recognizable color is matched.
 */
export function resolveColorHexFromName(rawName: string): string | null {
  if (!rawName || typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;

  const directHex = normalizeHex(trimmed);
  if (directHex) return directHex;

  const normalized = trimmed
    .toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (FASHION_COLOR_MAP[normalized]) {
    return FASHION_COLOR_MAP[normalized];
  }

  const compact = normalized.replace(/[\s-]+/g, '');
  if (FASHION_COLOR_MAP[compact]) {
    return FASHION_COLOR_MAP[compact];
  }

  // Standard CSS named color check (handles "cornflowerblue", "rebeccapurple", "darkolivegreen", etc.)
  const cssColor =
    resolveBrowserCssColor(normalized) || resolveBrowserCssColor(compact);
  if (cssColor) return cssColor;

  // Try modifier + base color (e.g. "Deep Emerald", "Pale Lavender", "Soft Olive", "Dark Red")
  const tokens = normalized.split(/[\s-]+/).filter(Boolean);
  if (tokens.length >= 2) {
    const tailTwo = tokens.slice(-2).join(' ');
    const tailOne = tokens[tokens.length - 1];
    const modifier = tokens[0];
    const baseHex =
      FASHION_COLOR_MAP[tailTwo] ||
      FASHION_COLOR_MAP[tailOne] ||
      resolveBrowserCssColor(tailOne);

    if (baseHex) {
      if (['light', 'pale', 'soft', 'pastel', 'baby', 'ice'].includes(modifier)) {
        return adjustHexBrightness(baseHex, 0.35);
      }
      if (['dark', 'deep', 'midnight', 'rich'].includes(modifier)) {
        return adjustHexBrightness(baseHex, -0.35);
      }
      return baseHex;
    }

    // Check any token from right to left (e.g., "Red Cotton" -> Red)
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const tok = tokens[i];
      const match = FASHION_COLOR_MAP[tok] || resolveBrowserCssColor(tok);
      if (match) return match;
    }
  }

  return null;
}

/**
 * Returns the effective hex swatch for a product color, repairing legacy entries
 * where a non-black color name was saved with the default `#111111`/`#000000` fallback.
 */
export function resolveEffectiveColorHex(name: string, savedHex?: string): string {
  const cleanSaved = typeof savedHex === 'string' ? normalizeHex(savedHex) : null;
  const isDefaultBlack =
    !cleanSaved || cleanSaved === '#111111' || cleanSaved === '#000000';

  if (!isDefaultBlack && cleanSaved) {
    return cleanSaved;
  }

  if (!BLACK_NAME_PATTERN.test(name || '')) {
    const resolved = resolveColorHexFromName(name);
    if (resolved) return resolved;
  }

  return cleanSaved || '#111111';
}

export function normalizeProductColor(color: ProductColor): ProductColor {
  return {
    name: color.name,
    hex: resolveEffectiveColorHex(color.name, color.hex),
  };
}
