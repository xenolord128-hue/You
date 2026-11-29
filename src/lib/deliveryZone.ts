import type { DeliveryMethod } from '../types/ecommerce';

export type DeliveryZone = 'inside_dhaka' | 'outside_dhaka';

export interface DeliveryLocationInput {
  city?: string | null;
  area?: string | null;
  address?: string | null;
  postalCode?: string | null;
}

const OUTSIDE_DHAKA_BORDER_AND_SUBURB_TERMS = [
  'savar',
  'ashulia',
  'hemayetpur',
  'aminbazar',
  'amin bazar',
  'birulia',
  'zirani',
  'zirabo',
  'baipayl',
  'nobinagar',
  'nabinagar',
  'jahangirnagar',
  'dhamrai',
  'keraniganj',
  'keranigonj',
  'dohar',
  'gazipur',
  'tongi',
  'joydebpur',
  'joydevpur',
  'konabari',
  'kaliakair',
  'kaliakoir',
  'kaliganj',
  'kapasia',
  'sreepur',
  'board bazar',
  'boardbazar',
  'rajendrapur',
  'pubail',
  'mawna',
  'narayanganj',
  'narayangonj',
  'fatullah',
  'siddhirganj',
  'siddirganj',
  'chashara',
  'chasara',
  'rupganj',
  'sonargaon',
  'araihazar',
  'kanchpur',
  'tarabo',
  'bhulta',
  'purbachal',
  'সাভার',
  'আশুলিয়া',
  'আশুলিয়া',
  'হেমায়েতপুর',
  'আমিনবাজার',
  'ধামরাই',
  'কেরানীগঞ্জ',
  'দোহার',
  'গাজীপুর',
  'টঙ্গী',
  'জয়দেবপুর',
  'কোনাবাড়ী',
  'কালিয়াকৈর',
  'শ্রীপুর',
  'নারায়ণগঞ্জ',
  'নারায়ণগঞ্জ',
  'ফতুল্লা',
  'সিদ্ধিরগঞ্জ',
  'চাষাড়া',
  'রূপগঞ্জ',
  'সোনারগাঁও',
  'আড়াইহাজার',
];

const OUTSIDE_DHAKA_DISTRICT_TERMS = [
  ...OUTSIDE_DHAKA_BORDER_AND_SUBURB_TERMS,
  'bandar',
  'dhaka division',
  'ঢাকা বিভাগ',
  'bagerhat',
  'bandarban',
  'barguna',
  'barisal',
  'barishal',
  'bhola',
  'bogra',
  'bogura',
  'brahmanbaria',
  'chandpur',
  'chapainawabganj',
  'chattogram',
  'chittagong',
  'chuadanga',
  'comilla',
  'cumilla',
  'cox s bazar',
  'coxs bazar',
  'coxsbazar',
  'dinajpur',
  'faridpur',
  'feni',
  'gaibandha',
  'gopalganj',
  'habiganj',
  'jamalpur',
  'jessore',
  'jashore',
  'jhalokati',
  'jhalokathi',
  'jhenaidah',
  'joypurhat',
  'khagrachari',
  'khulna',
  'kishoreganj',
  'kurigram',
  'kushtia',
  'lakshmipur',
  'lalmonirhat',
  'madaripur',
  'magura',
  'manikganj',
  'meherpur',
  'moulvibazar',
  'munshiganj',
  'mymensingh',
  'naogaon',
  'narail',
  'narsingdi',
  'natore',
  'netrokona',
  'nilphamari',
  'noakhali',
  'pabna',
  'panchagarh',
  'patuakhali',
  'pirojpur',
  'rajbari',
  'rajshahi',
  'rangamati',
  'rangpur',
  'satkhira',
  'shariatpur',
  'sherpur',
  'sirajganj',
  'sunamganj',
  'sylhet',
  'tangail',
  'thakurgaon',
];

const DHAKA_CITY_EXACT_NAMES = new Set([
  'dhaka',
  'dhaka city',
  'dhaka metro',
  'dhaka metropolitan',
  'dhaka north',
  'dhaka south',
  'dhaka north city corporation',
  'dhaka south city corporation',
  'dncc',
  'dscc',
  'dhaka sadar',
  'ঢাকা',
  'ঢাকা সিটি',
  'ঢাকা মেট্রো',
]);

const DHAKA_METRO_AREAS = [
  'dhanmondi',
  'gulshan',
  'banani',
  'baridhara',
  'bashundhara',
  'uttara',
  'mirpur',
  'mohammadpur',
  'motijheel',
  'badda',
  'khilgaon',
  'rampura',
  'malibagh',
  'moghbazar',
  'shantinagar',
  'kakrail',
  'farmgate',
  'tejgaon',
  'mohakhali',
  'cantonment',
  'lalbagh',
  'wari',
  'jatrabari',
  'khilkhet',
  'paltan',
  'ramna',
  'shahbagh',
  'adabor',
  'kafrul',
  'pallabi',
  'shah ali',
  'kalabagan',
  'new market',
  'gendaria',
  'sutrapur',
  'kotwali',
  'chawkbazar',
  'hazaribagh',
  'kamrangirchar',
  'demra',
  'shyampur',
  'sabujbagh',
  'mugda',
  'vatara',
  'bhashantek',
  'rupnagar',
  'darus salam',
  'banasree',
  'aftabnagar',
  'niketan',
  'nikunja',
  'shewrapara',
  'kazipara',
  'agargaon',
  'eskaton',
  'panthapath',
  'elephant road',
  'azimpur',
  'jigatala',
  'shyamoli',
  'kallyanpur',
  'gulistan',
  'banglamotor',
  'karwan bazar',
  'kawran bazar',
  'hatirjheel',
];

function normalizeLocationText(value?: string | null): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\w\s\u0980-\u09FF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsWholeTerm(normalizedText: string, term: string): boolean {
  if (!normalizedText || !term) return false;
  const padded = ` ${normalizedText} `;
  return padded.includes(` ${term} `);
}

function containsAnyTerm(normalizedText: string, terms: readonly string[]): boolean {
  if (!normalizedText) return false;
  return terms.some((term) => containsWholeTerm(normalizedText, term));
}

function extractPostalNumber(postalCode?: string | null): number | null {
  const match = String(postalCode || '').trim().match(/^(\d{4})$/);
  if (!match) return null;
  const code = Number.parseInt(match[1], 10);
  if (!Number.isFinite(code) || code === 0) return null;
  return code;
}

export function classifyDeliveryZone(
  input: DeliveryLocationInput | string | null | undefined
): DeliveryZone {
  const loc: DeliveryLocationInput =
    typeof input === 'string' ? { city: input } : input || {};

  const normCity = normalizeLocationText(loc.city);
  const normArea = normalizeLocationText(loc.area);
  const normAddress = normalizeLocationText(loc.address);

  // 1. Explicit Outside-Dhaka locations ALWAYS take precedence over any "Dhaka" text
  //    (e.g., "Savar (Dhaka)", city="Dhaka" + area="Savar", Gazipur, Narayanganj, etc.)
  if (
    containsAnyTerm(normCity, OUTSIDE_DHAKA_DISTRICT_TERMS) ||
    containsAnyTerm(normArea, OUTSIDE_DHAKA_DISTRICT_TERMS) ||
    containsAnyTerm(normAddress, OUTSIDE_DHAKA_BORDER_AND_SUBURB_TERMS)
  ) {
    return 'outside_dhaka';
  }

  // 2. If a real 4-digit Bangladesh postal code is provided:
  //    1000-1299 = Dhaka Metro; 1300-1399 = Dhaka District outside Metro (Savar 1340, etc.);
  //    1400+ = Narayanganj, Gazipur, and rest of Bangladesh.
  const postalNum = extractPostalNumber(loc.postalCode);
  if (postalNum !== null && postalNum >= 1300) {
    return 'outside_dhaka';
  }

  // 3. Evaluate the selected/entered City/District without relying on a generic ".includes('dhaka')" check
  const cleanCity = normCity
    .replace(/\b(?:bangladesh|bd)\b/g, ' ')
    .replace(/\b\d{4}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanCity) {
    return 'outside_dhaka';
  }

  if (DHAKA_CITY_EXACT_NAMES.has(cleanCity)) {
    return 'inside_dhaka';
  }

  // "Dhaka District" (e.g. from Maps administrative_area_level_2) is Inside Dhaka only if
  // paired with a known Dhaka Metro area or Dhaka Metro postal code (1000-1299)
  if (cleanCity === 'dhaka district' || cleanCity === 'dhaka zila') {
    if (
      containsAnyTerm(normArea, DHAKA_METRO_AREAS) ||
      (postalNum !== null && postalNum >= 1000 && postalNum <= 1299)
    ) {
      return 'inside_dhaka';
    }
    return 'outside_dhaka';
  }

  // Known Dhaka Metro neighborhoods entered directly in city (e.g. "Dhanmondi", "Uttara, Dhaka")
  if (containsAnyTerm(cleanCity, DHAKA_METRO_AREAS)) {
    return 'inside_dhaka';
  }

  return 'outside_dhaka';
}

export function isInsideDhakaLocation(
  input: DeliveryLocationInput | string | null | undefined
): boolean {
  return classifyDeliveryZone(input) === 'inside_dhaka';
}

export function getDeliveryZoneLabel(
  input: DeliveryLocationInput | string | null | undefined
): 'Inside Dhaka' | 'Outside Dhaka' {
  return isInsideDhakaLocation(input) ? 'Inside Dhaka' : 'Outside Dhaka';
}

export function calculateDeliveryShipping(params: {
  city?: string | null;
  area?: string | null;
  address?: string | null;
  postalCode?: string | null;
  subtotal: number;
  deliveryMethod: DeliveryMethod;
  insideDhakaCharge: number;
  outsideDhakaCharge: number;
  expressSurcharge: number;
  freeShippingThreshold: number;
}): {
  zone: DeliveryZone;
  zoneLabel: 'Inside Dhaka' | 'Outside Dhaka';
  isInsideDhaka: boolean;
  baseShipping: number;
  freeEligible: boolean;
  deliveryCharge: number;
} {
  const zone = classifyDeliveryZone({
    city: params.city,
    area: params.area,
    address: params.address,
    postalCode: params.postalCode,
  });
  const isInsideDhaka = zone === 'inside_dhaka';
  const zoneLabel = isInsideDhaka ? 'Inside Dhaka' : 'Outside Dhaka';
  const baseShipping = isInsideDhaka
    ? Math.max(0, Number(params.insideDhakaCharge) || 0)
    : Math.max(0, Number(params.outsideDhakaCharge) || 0);
  const subtotal = Math.max(0, Number(params.subtotal) || 0);
  const freeThreshold = Math.max(0, Number(params.freeShippingThreshold) || 0);
  const freeEligible = freeThreshold > 0 && subtotal >= freeThreshold && subtotal > 0;
  const expressSurcharge = Math.max(0, Number(params.expressSurcharge) || 0);

  const deliveryCharge =
    subtotal === 0
      ? 0
      : params.deliveryMethod === 'Express Delivery'
      ? (freeEligible ? 0 : baseShipping) + expressSurcharge
      : freeEligible
      ? 0
      : baseShipping;

  return {
    zone,
    zoneLabel,
    isInsideDhaka,
    baseShipping,
    freeEligible,
    deliveryCharge,
  };
}
