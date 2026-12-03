// One-time carry-over of the orders already placed with the factory, taken from
// the two Google Sheets used before the Production Board (read Dec 3, 2026):
//   R = "ROCKNOT Reorder Plan" › Reorder Plan tab ("Orly order qty")
//   N = same sheet › New Arrivals tab ("ORLY ORDER" / "Confirmed qty")
//   O = same sheet › ORLY ORDER tab (new 2027 styles, not in Shopify yet)
//   B = "ROCKNOT Restock Report Nov 2026 (BFCM)" ("ORLY ORDER"), only the
//       rows that are not already on the Reorder Plan (an item on both sheets
//       is one order, and the Reorder Plan number wins).
// Rows that said "ordered" with no number use that row's suggested quantity.
// The Spring/Summer 2027 tab is deliberately left out.

export type LegacyStage = 'ordered' | 'production' | 'shipped';
export interface LegacyLine {
  src: 'R' | 'N' | 'O' | 'B';
  family: string;
  option: string;
  /** Units; 0 when the sheet gave boxes instead. */
  qty: number;
  /** Boxes, where the sheet said "1 box" / "2 box". */
  boxes?: number;
  stage: LegacyStage;
  /** Not in Shopify yet: carried over as a new arrival under the sheet's name. */
  isNew?: boolean;
  note?: string;
  /** The sheet said "Prepared material": the factory has started, so it sits in In production. */
  prepared?: boolean;
}

type Row = [string, number | `${number}b`, string?];
const o: LegacyStage = 'ordered';
const p: LegacyStage = 'production';
const s: LegacyStage = 'shipped';

function block(src: LegacyLine['src'], family: string, stage: LegacyStage, rows: Row[], isNew = false): LegacyLine[] {
  return rows.map(([option, q, note]) => typeof q === 'number'
    ? { src, family, option, qty: q, stage, note, ...(isNew ? { isNew } : {}) }
    : { src, family, option, qty: 0, boxes: parseInt(q, 10), stage, note, ...(isNew ? { isNew } : {}) });
}

/** Sheet status "Prepared material" → In production. */
const prepared = (lines: LegacyLine[]): LegacyLine[] => lines.map(l => ({ ...l, stage: 'production' as const, prepared: true }));

const sizes = (color: string, list: [string, number][]): Row[] => list.map(([size, q]) => [`${color} ${size}`.trim(), q]);

export const LEGACY_ORDERS: LegacyLine[] = [
  // ── Reorder Plan ──
  ...block('R', 'GEM Strap', p, [
    ['Crystal 46" / Gold', 100, 'Sheet: 250 ordered, 100 confirmed'], ['Crystal 50" / Gold', 100, 'Sheet: 200 ordered, 100 confirmed'],
    ['Crystal 56" / Gold', 100, 'Sheet: 150 ordered, 100 confirmed'], ['Crystal 14" Wristlet / Gold', 100],
  ]),
  ...prepared(block('R', 'CHAIN Strap', o, [['Confetti 30"', 150], ['Confetti 46"', 75]])),
  ...block('R', 'ETERNITY Strap', o, [['Confetti', 250]]),
  ...prepared(block('R', 'SPIRAL Strap', o, [
    ['Champagne Bubbles 46"', 120], ['Crystal 56"', 59, 'Sheet also has a second Crystal 56" row marked 2 box'],
    ['Crystal 30"', '2b'], ['Crystal 40"', '2b'], ['Crystal 46"', '2b'], ['Crystal 50"', '2b'], ['Jet 46"', '2b'], ['Confetti 46"', '2b'],
  ])),
  ...prepared(block('R', 'PETITE CROWN Strap', o, [
    ['Crystal 46"', 70], ['Gunmetal 46"', 50], ['Jet Black 46"', 50], ['Jet Black 50"', 50], ['Denim Diamond 50"', 50], ['Denim Diamond 46"', 50], ['Confetti 46"', 75],
  ])),
  ...block('R', 'PETITE CROWN Strap', o, [['Rose Gold 30"', 50], ['Ruby Red 46"', 50], ['Teal 30"', 50], ['Teal 46"', 50]]),
  ...prepared(block('R', 'MAGNUM CROWN Strap', o, [['Champagne Bubbles 30"', 50]])),
  ...prepared(block('R', 'TWIN Strap', o, [['Crystal 46"', 40]])),
  ...prepared(block('R', 'LACE Strap', o, [['Crystal 30"', 50], ['Amber 30"', 40], ['Jet 30"', 50], ['Confetti 30"', 50], ['Antique Gold 30"', 50], ['Champagne Bubbles 46"', 50]])),
  ...prepared(block('R', 'SWING Strap', o, [['Confetti', 50]])),
  ...block('R', 'EDGE Strap', o, [['Gunmetal Camo 30"', 50], ['Gunmetal Camo 36"', 75], ['Gunmetal Camo 46"', 50], ['Gunmetal Camo 50"', 50]]),
  ...block('R', 'Eden 2-in-1 Clutch', o, [['Confetti 30"', 75, 'Sheet said "ordered"']]),
  ...block('R', 'THE TRANSFORMER', o, [['Champagne Bubbles', 80, 'Sheet said "ordered"']]),
  ...block('R', 'Romi Twist Wristlet', o, [['Crystal', 60]]),
  ...block('R', 'Gali Chain Top', o, [
    ...sizes('Champagne Bubbles', [['S', 300], ['M', 300], ['L', 100], ['XL', 70]]),
    ...sizes('Crystal Black', [['S', 300], ['M', 200], ['L', 150], ['XL', 120]]),
    ...sizes('Crystal Ivory', [['S', 80], ['M', 80]]),
  ]),
  ...block('R', 'Multi Strand Necklace', o, [['Champagne Bubbles 15.5"', 90, 'Sheet said "ordered"'], ['Crystal 15.5"', 100]]),
  ...block('R', 'Multi Strand Cuff Bracelet', o, [
    ['Champagne Bubbles 6.5"', 130], ['Champagne Bubbles 7"', 130], ['Champagne Bubbles 7.5"', 70], ['Champagne Bubbles 8"', 60], ['Crystal 6.5"', 100], ['Crystal 7"', 100],
  ]),
  ...block('R', 'Crystal Knot Necklace', o, [['Crystal 13"', 70, 'Sheet said "ordered"']]),
  ...block('R', 'Knot Bracelet Set', o, [['Crystal 6" / 6.5"', 80, 'Sheet said "ordered"']]),
  ...block('R', 'LARIAT Necklace', o, [['Champagne Bubbles', 50]]),
  ...block('R', 'Petite Anklet', o, [['Crystal', 150], ['Champagne Bubbles', 100]]),
  ...block('R', '2-in-1 Sunglass Chain', o, [['Crystal Gold', 80], ['Champagne Bubbles', 50]]),

  // ── New Arrivals ──
  ...block('N', 'ETERNITY Strap', p, [['Chocolate', 500]]),
  ...block('N', 'CHAIN Strap', p, [['Chocolate 30"', 200], ['Chocolate 46"', 300], ['Chocolate 50"', 100], ['Chocolate 56"', 80]]),
  ...block('N', 'LACE Strap', p, [['Chocolate 20"', 200], ['Chocolate 30"', 200], ['Cobalt Blue 30"', 40]]),
  ...block('N', 'SWING Strap', s, [['Chocolate', 250]]),
  ...block('N', 'FIA Drawstring Bag', s, [['Chocolate Suede', 200]]),
  ...block('N', 'DUO Bag', s, [['Chocolate Suede', 200]]),
  ...block('N', 'Hezi Leather Shoulder Bag', o, [['Espresso, Chocolate strap', 40, 'Sheet said "ordered"']]),
  ...block('N', 'ORI Hobo Bag', o, [['Chocolate Suede, Chocolate strap', 60, 'Sheet said "ordered"']]),
  ...block('N', 'RO Sling Bag', o, [['Black', 140, 'Sheet said "ordered"']]),
  ...prepared(block('N', 'ZOE Tassel Belt', o, [['Crystal', 100], ['Champagne Bubbles', 50], ['Gunmetal', 100]])),
  ...block('N', 'Hoodie Black', o, [
    ['Small', 650, 'October order'], ['Medium', 500, 'October order'], ['Large', 250, 'October order'], ['Extra Large', 250, 'October order'],
    ['Small', 480, 'New order ("ordered")'], ['Medium', 480, 'New order ("ordered")'], ['Large', 410, 'New order ("ordered")'],
  ]),
  ...block('N', 'Hoodie Heather Grey', o, [
    ['Small', 250, 'October order'], ['Medium', 250, 'October order'], ['Large', 100, 'October order'], ['Extra Large', 100, 'October order'],
    ['Small', 440, 'New order ("ordered")'], ['Medium', 350, 'New order ("ordered")'], ['Large', 170, 'New order ("ordered")'],
  ]),
  ...prepared(block('N', 'TASSEL Statement Strings Set', o, [['Crystal', 500], ['Champagne Bubbles', 500], ['Black', 400], ['Gunmetal', 500], ['Antique Gold', 250], ['Rose Gold', 200]])),
  ...prepared(block('N', 'SWING Statement Strings Set', o, [
    ['Crystal', 500], ['Cobalt', 500], ['Champagne Bubbles', 500], ['Antique Gold', 500], ['Emerald', 400], ['Scarlet', 300], ['Gunmetal', 200],
    ['Denim Diamond', 200], ['Ruby Red', 200], ['Yellow', 100], ['Orange', 100], ['Amethyst', 50], ['Teal', 50],
  ])),
  ...prepared(block('N', 'LOOP Statement Strings Set', o, [
    ['Crystal', 500], ['Scarlet', 200], ['Cobalt', 200], ['Pink Sugar', 200], ['Black', 200], ['Gunmetal', 200], ['Ruby Red', 150], ['Amethyst', 100],
    ['Antique Gold', 100], ['Emerald', 100], ['Yellow', 50], ['Midnight', 80], ['Denim Diamond', 50], ['Orange', 50], ['Teal', 50], ['Champagne Bubbles', 100],
  ])),

  // ── BFCM restock sheet (only what is not already on the Reorder Plan) ──
  ...block('B', '6in Extender Chain', o, [['Gunmetal', 500]]),
  ...block('B', 'SWING Strap', o, [['Crystal', '2b'], ['Pink Sugar', '1b']]),
  ...block('B', 'LACE Strap', o, [['Jet 46"', '2b'], ['Champagne Bubbles 30"', '2b'], ['Amber 46"', '1b']]),
  ...block('B', 'PETITE CROWN Strap', o, [['Amethyst 46"', '1b'], ['Amethyst 50"', '2b'], ['Champagne Bubbles 46"', '2b'], ['Ruby Red 30"', '2b']]),
  ...block('B', 'CHAIN Strap', o, [['Gunmetal 46"', '2b'], ['Champagne Bubbles 30"', '2b'], ['Crystal 46"', '2b']]),
  ...block('B', 'SPIRAL Strap', o, [['Gunmetal 56"', '1b'], ['Champagne Bubbles 30"', '2b'], ['Champagne Bubbles 50"', '2b'], ['Emerald 46"', '1b']]),
  ...block('B', 'BOW Strap', o, [['Crystal 46"', '1b']]),
  ...block('B', 'ETERNITY Strap', o, [['Midnight', '2b']]),

  // ── ORLY ORDER tab: new 2027 styles the factory already has ──
  ...block('O', 'EDGE Strap', o, sizes('Crystal / Black Leather', [['20"', 200], ['36"', 250], ['46"', 250], ['50"', 150]]), true),
  ...prepared(block('O', 'EDGE Strap', o, [
    ...sizes('Chocolate / Brown Leather', [['20"', 200], ['36"', 250], ['46"', 250], ['50"', 150]]).map(r => [r[0], r[1], 'New Arrivals tab says 200 / 200 / 100 for 36" / 46" / 50"'] as Row),
  ], true)),
  ...block('O', 'Chain Top', o, sizes('Champagne / Black Satin', [['S', 100], ['M', 100], ['L', 100], ['XL', 50]]), true),
  ...block('O', 'SWING Strap', o, [['LCT AB', 300]], true),
  ...block('O', 'MAGNUM CROWN Strap', o, sizes('LCT AB', [['30"', 250], ['46"', 250], ['50"', 150]]), true),
  ...block('O', 'TWIN Strap', o, [...sizes('LCT AB', [['30"', 250], ['46"', 250], ['50"', 150]]), ...sizes('Rose', [['30"', 250], ['46"', 250], ['50"', 150]])], true),
  ...block('O', 'PETITE CROWN Strap', o, [...sizes('LCT AB', [['30"', 250], ['46"', 250], ['50"', 150]]), ...sizes('Rose', [['30"', 250], ['46"', 250], ['50"', 150]])], true),
  ...block('O', 'SPIRAL Strap', o, sizes('LCT AB', [['30"', 250], ['46"', 250], ['50"', 250], ['56"', 100]]), true),
  ...block('O', 'OZZIE', o, [['Rose', 250]], true),
  ...block('O', 'CHAIN Strap', o, sizes('Rose', [['30"', 250], ['46"', 250], ['50"', 150]]), true),
  ...block('O', 'LINK PETITE', o, sizes('Rose', [['16"', 150], ['20"', 100]]), true),
  ...block('O', 'Basketweave Bag', o, [['', 250]], true),
  ...block('O', 'Drawstring Pebble', o, [['', 250]], true),
  ...block('O', 'NOA Suede', o, [['Pink', 250]], true),
  ...block('O', 'DUO Insert', o, [['', 250]], true),
];

/** On the sheets with no quantity, so not carried over. */
export const LEGACY_NO_QTY = [
  'EDGE Strap, Lt Red / Red Leather', 'New OZ Strap, Crystal', 'New OZ Strap, LCT AB', 'New OZ Strap, Light Peach AB',
  'NOA Foldover, Olive Suede', 'NOA Foldover, Black PU', 'Pocket Bag, Taupe Suede', 'GEM Strap, Confetti 14" Wristlet (In production, no quantity)',
];

// ── Matching a sheet line to a Shopify product + variant ──
const STOP = new Set(['strap', 'set', 'bag', 'the', 'all', 'and', 'with', 'in', 'crossbody', 'shoulder', 'necklace', 'bracelet']);
export function legacyTokens(text: string): string[] {
  return text.toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*(?:"|”|in\b|inch\b)/g, '$1in ')
    .replace(/[^a-z0-9.]+/g, ' ').split(' ')
    .filter(w => w && !STOP.has(w))
    .map(w => w === 'xl' || w === 'extra' ? 'xl' : w === 'small' ? 's' : w === 'medium' ? 'm' : w === 'large' ? 'l' : w)
    .filter((w, i, a) => !(w === 'l' && a[i - 1] === 'xl'));
}

export interface InvLike { product: string; variant: string }
/** The one inventory item whose words contain every word of the sheet line; null if none or a tie. */
export function matchLegacy(line: LegacyLine, inv: InvLike[]): InvLike | null {
  const want = legacyTokens(`${line.family} ${line.option}`);
  if (want.length === 0) return null;
  let best: InvLike | null = null; let bestExtra = Infinity; let tie = false;
  for (const i of inv) {
    const have = legacyTokens(`${i.product} ${i.variant}`);
    if (!want.every(w => have.includes(w))) continue;
    const extra = have.length - want.length;
    if (extra < bestExtra) { best = i; bestExtra = extra; tie = false; }
    else if (extra === bestExtra) tie = true;
  }
  return tie ? null : best;
}
