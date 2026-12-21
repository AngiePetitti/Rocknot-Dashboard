// Ask-the-Analyst chat persistence — keyed to the signed-in user's email so
// conversations survive browser data clears and sync across devices, while
// staying private per login.
//
// Storage is a Google Sheet OWNED BY THE SERVICE ACCOUNT (created on first
// save, never shared), so unlike the calendar sheet no human account can open
// it — only the dashboard can read it. The chat sheet's id is remembered in a
// hidden "_meta" tab of the calendar sheet so it isn't re-created on every
// serverless cold start.
//
// Chat sheet layout, tab "Chats" (row 1 = header):
//   A: Email | B: Index | C: Role | D: Content | E: Updated At

import { getClient } from '@/src/lib/client';
import { JWT } from 'google-auth-library';

export interface StoredChatMsg { role: 'user' | 'assistant'; content: string }

const CALENDAR_SHEET_ID = (process.env.CALENDAR_SHEET_ID || '').trim();
const META_TAB = '_meta';
const CHAT_TAB = 'Chats';
const MAX_MESSAGES = 40;

export function isChatStoreConfigured(): boolean {
  return Boolean(
    (process.env.GCP_SERVICE_ACCOUNT_KEY || '').trim() &&
    ((process.env.PRIVATE_SHEET_ID || '').trim() || CALENDAR_SHEET_ID)
  );
}

let jwt: JWT | null = null;
async function getToken(): Promise<string> {
  const key = (process.env.GCP_SERVICE_ACCOUNT_KEY || '').trim();
  if (!key) throw new Error('GCP_SERVICE_ACCOUNT_KEY not configured');
  if (!jwt) {
    const creds = JSON.parse(key);
    jwt = new JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
  }
  const t = await jwt.getAccessToken();
  if (!t.token) throw new Error('Could not obtain Google access token for Sheets');
  return t.token;
}

async function api(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  // Sheets' per-minute quota trips during bursts (dashboards + crons share
  // one service account); 429s are transient, so retry with backoff before
  // surfacing — a swallowed read failure here once ERASED checklist state
  // (empty read + save = wiped store).
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, attempt * 1500));
    const token = await getToken();
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
      cache: 'no-store',
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return json as Record<string, unknown>;
    const msg = (json as { error?: { message?: string } })?.error?.message || `Sheets API error ${res.status}`;
    lastErr = new Error(msg);
    if (res.status !== 429 && !/quota exceeded/i.test(msg)) break;
  }
  throw lastErr || new Error('Sheets API error');
}

// ── Chat-sheet id bookkeeping ────────────────────────────────────────────
// Preferred: PRIVATE_SHEET_ID — a sheet the owner created and shared ONLY
// with the service account (service accounts can no longer reliably create
// their own files due to Google storage-quota rules). Fallback: an SA-owned
// sheet whose id is persisted in the calendar sheet's hidden _meta tab.
// Strip ALL whitespace (not just ends) — pasted values on mobile often pick up
// stray line breaks mid-string, which Google reports as "entity not found".
const PRIVATE_SHEET_ID = (process.env.PRIVATE_SHEET_ID || '').replace(/\s+/g, '');
let cachedChatSheetId: string | null = null;
let privateTabsEnsured = false;

async function ensurePrivateTabs(sheetId: string): Promise<void> {
  if (privateTabsEnsured) return;
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: CHAT_TAB } } }] }),
    });
    await api(`/${sheetId}/values/${CHAT_TAB}!A1?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${CHAT_TAB}!A1`, majorDimension: 'ROWS', values: [['Email', 'Index', 'Role', 'Content', 'Updated At']] }),
    });
  } catch { /* tab already exists */ }
  privateTabsEnsured = true;
}

async function readMetaChatSheetId(): Promise<string | null> {
  try {
    const data = await api(`/${CALENDAR_SHEET_ID}/values/${META_TAB}!A1:B1`) as { values?: string[][] };
    const row = data.values?.[0];
    if (row?.[0] === 'CHAT_SHEET_ID' && row[1]?.trim()) return row[1].trim();
  } catch { /* tab may not exist yet */ }
  return null;
}

async function writeMetaChatSheetId(id: string): Promise<void> {
  try {
    await api(`/${CALENDAR_SHEET_ID}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: META_TAB, hidden: true } } }] }),
    });
  } catch { /* tab already exists */ }
  await api(`/${CALENDAR_SHEET_ID}/values/${META_TAB}!A1?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ range: `${META_TAB}!A1`, majorDimension: 'ROWS', values: [['CHAT_SHEET_ID', id]] }),
  });
}

async function createChatSheet(): Promise<string> {
  const created = await api('', {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: `${getClient().name} Analyst Chats (private — do not share)` },
      sheets: [{ properties: { title: CHAT_TAB } }],
    }),
  }) as { spreadsheetId?: string };
  if (!created.spreadsheetId) throw new Error('Failed to create chat storage sheet');
  await api(`/${created.spreadsheetId}/values/${CHAT_TAB}!A1?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ range: `${CHAT_TAB}!A1`, majorDimension: 'ROWS', values: [['Email', 'Index', 'Role', 'Content', 'Updated At']] }),
  });
  return created.spreadsheetId;
}

async function getChatSheetId(createIfMissing: boolean): Promise<string | null> {
  if (PRIVATE_SHEET_ID) {
    await ensurePrivateTabs(PRIVATE_SHEET_ID);
    return PRIVATE_SHEET_ID;
  }
  if (cachedChatSheetId) return cachedChatSheetId;
  let id = await readMetaChatSheetId();
  if (!id && createIfMissing) {
    id = await createChatSheet();
    await writeMetaChatSheetId(id);
  }
  cachedChatSheetId = id;
  return id;
}

// ── Saved reports (same private sheet, "Reports" tab) ────────────────────
// Report HTML exceeds the 50k-char cell limit, so each report is stored as
// ordered chunks: Email | ReportId | Title | Created At | Chunk # | Chunk
const REPORTS_TAB = 'Reports';
const CHUNK_SIZE = 45000;
const MAX_REPORTS_PER_USER = 30;

export interface SavedReportMeta { id: string; title: string; createdAt: string }

async function ensureReportsTab(sheetId: string): Promise<void> {
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: REPORTS_TAB } } }] }),
    });
    await api(`/${sheetId}/values/${REPORTS_TAB}!A1?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${REPORTS_TAB}!A1`, majorDimension: 'ROWS', values: [['Email', 'Report Id', 'Title', 'Created At', 'Chunk', 'Content']] }),
    });
  } catch { /* tab already exists */ }
}

async function readReportRows(sheetId: string): Promise<string[][]> {
  try {
    const data = await api(`/${sheetId}/values/${REPORTS_TAB}!A2:F`) as { values?: string[][] };
    return data.values || [];
  } catch {
    return []; // tab doesn't exist yet
  }
}

export async function listReports(email: string): Promise<SavedReportMeta[]> {
  const id = await getChatSheetId(false);
  if (!id) return [];
  const rows = await readReportRows(id);
  const seen = new Map<string, SavedReportMeta>();
  for (const r of rows) {
    if ((r[0] || '').toLowerCase() !== email.toLowerCase()) continue;
    if (r[4] !== '0') continue; // meta lives on the first chunk row
    seen.set(r[1], { id: r[1], title: r[2] || 'Untitled report', createdAt: r[3] || '' });
  }
  return Array.from(seen.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function saveReport(email: string, title: string, html: string): Promise<SavedReportMeta> {
  const sheetId = await getChatSheetId(true);
  if (!sheetId) throw new Error('Report storage unavailable');
  await ensureReportsTab(sheetId);

  // Cap per-user history so the sheet doesn't grow without bound.
  const existing = await listReports(email);
  for (const old of existing.slice(MAX_REPORTS_PER_USER - 1)) {
    await deleteReport(email, old.id);
  }

  const id = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = new Date().toISOString();
  const chunks: string[] = [];
  for (let i = 0; i < html.length; i += CHUNK_SIZE) chunks.push(html.slice(i, i + CHUNK_SIZE));
  const rows = chunks.map((c, i) => [email.toLowerCase(), id, title.slice(0, 200), createdAt, String(i), c]);
  await api(`/${sheetId}/values/${REPORTS_TAB}!A1:append?valueInputOption=RAW`, {
    method: 'POST',
    body: JSON.stringify({ range: `${REPORTS_TAB}!A1`, majorDimension: 'ROWS', values: rows }),
  });
  return { id, title, createdAt };
}

export async function getReport(email: string, reportId: string): Promise<string | null> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return null;
  const rows = await readReportRows(sheetId);
  const mine = rows
    .filter(r => (r[0] || '').toLowerCase() === email.toLowerCase() && r[1] === reportId)
    .sort((a, b) => Number(a[4]) - Number(b[4]));
  if (!mine.length) return null;
  return mine.map(r => r[5] || '').join('');
}

export async function deleteReport(email: string, reportId: string): Promise<void> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return;
  const rows = await readReportRows(sheetId);
  const keep = rows.filter(r => !((r[0] || '').toLowerCase() === email.toLowerCase() && r[1] === reportId));
  if (keep.length === rows.length) return;
  await api(`/${sheetId}/values/${REPORTS_TAB}!A2:F:clear`, { method: 'POST', body: '{}' });
  if (keep.length) {
    await api(`/${sheetId}/values/${REPORTS_TAB}!A2?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${REPORTS_TAB}!A2`, majorDimension: 'ROWS', values: keep }),
    });
  }
}

// ── Reorders (same private sheet, "Reorders" tab — shared) ───────────────
// One row per purchase-order line: when an item is marked ordered it leaves
// the restock alerts until received. Columns:
// Id | Product | Variant | Qty | Ordered Date | Ordered By | Status | Received Date | Expected | Stage | PO | Stage Date
// Stage (Production Board) is where an OPEN line is in the factory pipeline;
// PO groups the lines made in one production run.
const REORDERS_TAB = 'Reorders';
const REORDER_COLS = 18;
const REORDER_RANGE = `${REORDERS_TAB}!A2:R`;
const REORDER_HEADER = ['Id', 'Product', 'Variant', 'Qty', 'Ordered Date', 'Ordered By', 'Status', 'Received Date', 'Expected', 'Stage', 'PO', 'Stage Date', 'Est Completion', 'Shipping', 'Approved By', 'Ship Method', 'Ship Cost', 'Ordered Qty'];

// pending    — requested from the "Needs ordering" list, waiting for approval
// ordered    — approved; in the factory's queue, not started
// production — the factory is making it (estCompletion = when it will be done)
// shipped    — on its way (shipping = carrier / tracking, eta = arrival)
export type ReorderStage = 'pending' | 'ordered' | 'production' | 'shipped';
export const REORDER_STAGES: ReorderStage[] = ['pending', 'ordered', 'production', 'shipped'];

export interface Reorder {
  id: string;
  product: string;
  variant: string;
  qty: number;
  orderedDate: string;   // YYYY-MM-DD
  orderedBy: string;
  status: 'open' | 'received';
  receivedDate?: string;
  eta?: string;          // expected arrival, YYYY-MM-DD
  stage: ReorderStage;   // pipeline stage while open (rows logged before stages existed read as 'ordered')
  po?: string;           // production-run id shared by the lines ordered together
  stageDate?: string;    // YYYY-MM-DD the stage last changed
  estCompletion?: string; // YYYY-MM-DD the factory expects to finish
  shipping?: string;     // carrier / tracking / shipping note from the factory
  approvedBy?: string;   // who approved the order
  shipMethod?: string;   // fast_air | slow_air | boat
  shipCost?: string;     // total shipping price for the shipment, as typed (e.g. 420.50)
  origQty?: number;      // what was first ordered, kept once the quantity is changed (e.g. rounded to full boxes)
}

let reordersTabEnsured = false;
async function ensureReordersTab(sheetId: string): Promise<void> {
  if (reordersTabEnsured) return;
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: REORDERS_TAB } } }] }),
    });
  } catch { /* tab already exists */ }
  // Header is rewritten every time so tabs created before the Stage/PO
  // columns existed pick them up.
  await api(`/${sheetId}/values/${REORDERS_TAB}!A1?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ range: `${REORDERS_TAB}!A1`, majorDimension: 'ROWS', values: [REORDER_HEADER] }),
  }).then(() => { reordersTabEnsured = true; }).catch(() => {});
}

function rowToReorder(r: string[]): Reorder | null {
  if (!(r[0] || '').trim() || !(r[1] || '').trim()) return null;
  const stage = (r[9] || '').trim().toLowerCase() as ReorderStage;
  return {
    id: r[0].trim(),
    product: (r[1] || '').trim(),
    variant: (r[2] || '').trim(),
    qty: Number(String(r[3] || '0').replace(/[^0-9.]/g, '')) || 0,
    orderedDate: (r[4] || '').trim(),
    orderedBy: (r[5] || '').trim(),
    status: (r[6] || '').trim().toLowerCase() === 'received' ? 'received' : 'open',
    receivedDate: (r[7] || '').trim() || undefined,
    eta: (r[8] || '').trim() || undefined,
    stage: REORDER_STAGES.includes(stage) ? stage : 'ordered',
    po: (r[10] || '').trim() || undefined,
    stageDate: (r[11] || '').trim() || undefined,
    estCompletion: (r[12] || '').trim() || undefined,
    shipping: (r[13] || '').trim() || undefined,
    approvedBy: (r[14] || '').trim() || undefined,
    shipMethod: (r[15] || '').trim() || undefined,
    shipCost: (r[16] || '').trim() || undefined,
    origQty: Number(String(r[17] || '').replace(/[^0-9.]/g, '')) || undefined,
  };
}

function reorderToRow(r: Reorder): string[] {
  return [r.id, r.product, r.variant, String(r.qty), r.orderedDate, r.orderedBy, r.status, r.receivedDate || '', r.eta || '', r.stage, r.po || '', r.stageDate || '', r.estCompletion || '', r.shipping || '', r.approvedBy || '', r.shipMethod || '', r.shipCost || '', r.origQty ? String(r.origQty) : ''];
}

const padRow = (row: string[]): string[] => {
  const out = row.slice(0, REORDER_COLS);
  while (out.length < REORDER_COLS) out.push('');
  return out;
};

export async function getReorders(): Promise<Reorder[]> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return [];
  try {
    const data = await api(`/${sheetId}/values/${REORDER_RANGE}`) as { values?: string[][] };
    return (data.values || []).map(rowToReorder).filter((r): r is Reorder => r !== null);
  } catch {
    return [];
  }
}

const newReorderId = () => `po_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

/** Append several PO lines in one write (one production run = one call). */
export async function addReorders(list: Array<Omit<Reorder, 'id' | 'status' | 'stage'> & { stage?: ReorderStage }>): Promise<Reorder[]> {
  if (list.length === 0) return [];
  const sheetId = await getChatSheetId(true);
  if (!sheetId) throw new Error('Reorder storage unavailable');
  await ensureReordersTab(sheetId);
  const reorders: Reorder[] = list.map(r => ({ ...r, id: newReorderId(), status: 'open', stage: r.stage || 'ordered' }));
  await api(`/${sheetId}/values/${REORDERS_TAB}!A1:append?valueInputOption=RAW`, {
    method: 'POST',
    body: JSON.stringify({ range: `${REORDERS_TAB}!A1`, majorDimension: 'ROWS', values: reorders.map(reorderToRow) }),
  });
  return reorders;
}

export async function addReorder(r: Omit<Reorder, 'id' | 'status' | 'stage'> & { stage?: ReorderStage }): Promise<Reorder> {
  return (await addReorders([r]))[0];
}

export interface ReorderPatch {
  status?: 'open' | 'received'; receivedDate?: string; qty?: number; eta?: string; stage?: ReorderStage; stageDate?: string;
  estCompletion?: string; shipping?: string; approvedBy?: string; po?: string; shipMethod?: string; shipCost?: string;
  /** Per-line quantities (line id → qty), for approving a run with adjusted amounts. */
  qtys?: Record<string, number>;
  /** Rename the product on every line given (fixing a title). */
  product?: string;
}

/** Apply one patch to several PO lines (a whole production run) in one write. */
export async function updateReorders(ids: string[], patch: ReorderPatch): Promise<number> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) throw new Error('Reorder storage unavailable');
  const data = await api(`/${sheetId}/values/${REORDER_RANGE}`) as { values?: string[][] };
  const rows = data.values || [];
  const want = new Set(ids);
  const updates: { range: string; majorDimension: 'ROWS'; values: string[][] }[] = [];
  rows.forEach((raw, idx) => {
    if (!want.has((raw[0] || '').trim())) return;
    const row = padRow(raw);
    if (patch.product) row[1] = patch.product;
    if (patch.qty !== undefined) row[3] = String(patch.qty);
    if (patch.status) row[6] = patch.status;
    if (patch.receivedDate !== undefined) row[7] = patch.receivedDate;
    if (patch.eta !== undefined) row[8] = patch.eta;
    if (patch.stage) row[9] = patch.stage;
    if (patch.po !== undefined) row[10] = patch.po;
    if (patch.stageDate !== undefined) row[11] = patch.stageDate;
    if (patch.estCompletion !== undefined) row[12] = patch.estCompletion;
    if (patch.shipping !== undefined) row[13] = patch.shipping;
    if (patch.approvedBy !== undefined) row[14] = patch.approvedBy;
    if (patch.shipMethod !== undefined) row[15] = patch.shipMethod;
    if (patch.shipCost !== undefined) row[16] = patch.shipCost;
    const q = patch.qtys?.[(raw[0] || '').trim()];
    if (q !== undefined && q > 0 && String(Math.round(q)) !== row[3]) {
      // Keep what was first ordered; back at that number, the note goes away.
      if (!row[17]) row[17] = row[3];
      row[3] = String(Math.round(q));
      if (row[17] === row[3]) row[17] = '';
    }
    updates.push({ range: `${REORDERS_TAB}!A${idx + 2}`, majorDimension: 'ROWS', values: [row] });
  });
  if (updates.length === 0) throw new Error('Reorder not found');
  await api(`/${sheetId}/values:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ valueInputOption: 'RAW', data: updates }),
  });
  return updates.length;
}

/**
 * Mark lines shipped, possibly only part of each. shipQtys gives the units
 * shipping now per line id (missing = the whole line). What is not shipped
 * stays behind as its own line in production, and the shipped part becomes a
 * separate shipment (its own run id), so a second shipment later never merges
 * into the first. With nothing held back this is a plain stage change.
 */
export async function shipReorders(ids: string[], shipQtys: Record<string, number> | undefined, patch: ReorderPatch): Promise<void> {
  const lines = (await getReorders()).filter(r => ids.includes(r.id));
  if (lines.length === 0) throw new Error('Reorder not found');
  const now = (l: Reorder) => {
    const v = shipQtys?.[l.id];
    return v === undefined || !Number.isFinite(Number(v)) ? l.qty : Math.max(0, Math.min(l.qty, Math.round(Number(v))));
  };
  const shipping = lines.filter(l => now(l) > 0);
  if (shipping.length === 0) throw new Error('Nothing to ship');
  if (lines.every(l => now(l) === l.qty)) { await updateReorders(ids, patch); return; }
  // The remainder is written first: if the second write fails the board shows
  // too much on order, never too little.
  const rest = shipping.filter(l => now(l) < l.qty).map(l => {
    const { id: _id, status: _status, ...keep } = l;
    return { ...keep, qty: l.qty - now(l) };
  });
  if (rest.length > 0) await addReorders(rest);
  const base = (lines[0].po || lines[0].orderedDate).split('~')[0];
  await updateReorders(shipping.map(l => l.id), {
    ...patch, po: `${base}~s${Date.now().toString(36)}`,
    qtys: Object.fromEntries(shipping.map(l => [l.id, now(l)])),
  });
}

export async function updateReorder(id: string, patch: ReorderPatch): Promise<void> {
  await updateReorders([id], patch);
}

export async function deleteReorder(id: string): Promise<void> {
  return deleteReordersByIds([id]);
}

/** Remove several PO lines in one rewrite (used to drop a whole duplicated run). */
export async function deleteReordersByIds(ids: string[]): Promise<void> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return;
  const gone = new Set(ids);
  const data = await api(`/${sheetId}/values/${REORDER_RANGE}`) as { values?: string[][] };
  const rows = (data.values || []).filter(r => !gone.has((r[0] || '').trim())).map(padRow);
  await api(`/${sheetId}/values/${REORDER_RANGE}:clear`, { method: 'POST', body: '{}' });
  if (rows.length) {
    await api(`/${sheetId}/values/${REORDERS_TAB}!A2?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${REORDERS_TAB}!A2`, majorDimension: 'ROWS', values: rows }),
    });
  }
}

// ── Discontinued items (same private sheet, "Discontinued" tab — shared) ─
// Seasonal / not-coming-back products: skipped from the Monday order list and
// restock alerts permanently. Columns: Product | Variant | Skipped By | Date
const DISCONTINUED_TAB = 'Discontinued';

export interface DiscontinuedItem { product: string; variant: string; skippedBy: string; date: string }

async function ensureDiscontinuedTab(sheetId: string): Promise<void> {
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: DISCONTINUED_TAB } } }] }),
    });
    await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A1?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${DISCONTINUED_TAB}!A1`, majorDimension: 'ROWS', values: [['Product', 'Variant', 'Skipped By', 'Date']] }),
    });
  } catch { /* tab already exists */ }
}

export async function getDiscontinued(): Promise<DiscontinuedItem[]> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return [];
  try {
    const data = await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A2:D`) as { values?: string[][] };
    return (data.values || [])
      .filter(r => (r[0] || '').trim())
      .map(r => ({ product: r[0].trim(), variant: (r[1] || '').trim(), skippedBy: (r[2] || '').trim(), date: (r[3] || '').trim() }));
  } catch {
    return [];
  }
}

export async function addDiscontinued(item: Omit<DiscontinuedItem, 'date'> & { date?: string }): Promise<void> {
  const sheetId = await getChatSheetId(true);
  if (!sheetId) throw new Error('Storage unavailable');
  await ensureDiscontinuedTab(sheetId);
  await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A1:append?valueInputOption=RAW`, {
    method: 'POST',
    body: JSON.stringify({
      range: `${DISCONTINUED_TAB}!A1`, majorDimension: 'ROWS',
      values: [[item.product, item.variant, item.skippedBy, item.date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })]],
    }),
  });
}

export async function removeDiscontinued(product: string, variant: string): Promise<void> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return;
  const key = `${product}|${variant}`.toLowerCase();
  const data = await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A2:D`) as { values?: string[][] };
  const rows = (data.values || []).filter(r => `${(r[0] || '').trim()}|${(r[1] || '').trim()}`.toLowerCase() !== key);
  await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A2:D:clear`, { method: 'POST', body: '{}' });
  if (rows.length) {
    await api(`/${sheetId}/values/${DISCONTINUED_TAB}!A2?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${DISCONTINUED_TAB}!A2`, majorDimension: 'ROWS', values: rows }),
    });
  }
}

// ── Key-value settings (same private sheet, "Settings" tab) ──────────────
// Small rotating secrets and config the app must persist across deploys
// (e.g. the QuickBooks refresh token, which Intuit rotates on every use).
const SETTINGS_TAB = 'Settings';

async function ensureSettingsTab(sheetId: string): Promise<void> {
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: SETTINGS_TAB } } }] }),
    });
    await api(`/${sheetId}/values/${SETTINGS_TAB}!A1?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${SETTINGS_TAB}!A1`, majorDimension: 'ROWS', values: [['Key', 'Value']] }),
    });
  } catch { /* tab already exists */ }
}

// Strict read: throws on API failure instead of returning null, so callers
// can tell "key absent" from "read failed" — writers MUST use this before a
// read-modify-write or a quota blip turns into data loss.
export async function getKVStrict(key: string): Promise<string | null> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return null;
  const data = await api(`/${sheetId}/values/${SETTINGS_TAB}!A2:B`) as { values?: string[][] };
  const row = (data.values || []).find(r => (r[0] || '').trim() === key);
  return row ? (row[1] || '').trim() || null : null;
}

export async function getKV(key: string): Promise<string | null> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return null;
  try {
    const data = await api(`/${sheetId}/values/${SETTINGS_TAB}!A2:B`) as { values?: string[][] };
    const row = (data.values || []).find(r => (r[0] || '').trim() === key);
    return row ? (row[1] || '').trim() || null : null;
  } catch {
    return null;
  }
}

export async function setKV(key: string, value: string): Promise<void> {
  const sheetId = await getChatSheetId(true);
  if (!sheetId) throw new Error('Settings storage unavailable');
  await ensureSettingsTab(sheetId);
  const data = await api(`/${sheetId}/values/${SETTINGS_TAB}!A2:B`).catch(() => ({})) as { values?: string[][] };
  const rows = data.values || [];
  const idx = rows.findIndex(r => (r[0] || '').trim() === key);
  if (idx >= 0) {
    await api(`/${sheetId}/values/${SETTINGS_TAB}!A${idx + 2}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${SETTINGS_TAB}!A${idx + 2}`, majorDimension: 'ROWS', values: [[key, value]] }),
    });
  } else {
    await api(`/${sheetId}/values/${SETTINGS_TAB}!A1:append?valueInputOption=RAW`, {
      method: 'POST',
      body: JSON.stringify({ range: `${SETTINGS_TAB}!A1`, majorDimension: 'ROWS', values: [[key, value]] }),
    });
  }
}

// ── Goals (same private sheet, "Goals" tab — shared, not per-login) ──────
// One row per month: Month (YYYY-MM) | Revenue Goal | Ad Spend Budget
const GOALS_TAB = 'Goals';

export interface MonthGoal { month: string; revenueGoal: number; adBudget: number; pinned?: boolean }

async function ensureGoalsTab(sheetId: string): Promise<void> {
  try {
    await api(`/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: GOALS_TAB } } }] }),
    });
    await api(`/${sheetId}/values/${GOALS_TAB}!A1?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${GOALS_TAB}!A1`, majorDimension: 'ROWS', values: [['Month', 'Revenue Goal', 'Ad Spend Budget', 'Pinned']] }),
    });
  } catch { /* tab already exists */ }
}

export async function getGoals(): Promise<MonthGoal[]> {
  const sheetId = await getChatSheetId(false);
  if (!sheetId) return [];
  try {
    const data = await api(`/${sheetId}/values/${GOALS_TAB}!A2:D`) as { values?: string[][] };
    return (data.values || [])
      .filter(r => /^\d{4}-\d{2}$/.test((r[0] || '').trim()))
      .map(r => ({
        month: r[0].trim(),
        revenueGoal: Number(String(r[1] || '0').replace(/[^0-9.-]/g, '')) || 0,
        adBudget: Number(String(r[2] || '0').replace(/[^0-9.-]/g, '')) || 0,
        pinned: (r[3] || '').trim().toLowerCase() === 'yes',
      }))
      .sort((a, b) => a.month.localeCompare(b.month));
  } catch {
    return []; // tab doesn't exist yet
  }
}

export async function saveGoals(goals: MonthGoal[]): Promise<void> {
  const sheetId = await getChatSheetId(true);
  if (!sheetId) throw new Error('Goal storage unavailable');
  await ensureGoalsTab(sheetId);
  await api(`/${sheetId}/values/${GOALS_TAB}!A2:D:clear`, { method: 'POST', body: '{}' });
  const rows = goals
    .filter(g => /^\d{4}-\d{2}$/.test(g.month))
    .sort((a, b) => a.month.localeCompare(b.month))
    .map(g => [g.month, String(Math.round(g.revenueGoal)), String(Math.round(g.adBudget)), g.pinned ? 'yes' : '']);
  if (rows.length) {
    await api(`/${sheetId}/values/${GOALS_TAB}!A2?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${GOALS_TAB}!A2`, majorDimension: 'ROWS', values: rows }),
    });
  }
}

// ── Public API ───────────────────────────────────────────────────────────
export async function getChat(email: string): Promise<StoredChatMsg[]> {
  const id = await getChatSheetId(false);
  if (!id) return [];
  const data = await api(`/${id}/values/${CHAT_TAB}!A2:E`) as { values?: string[][] };
  const mine = (data.values || [])
    .filter(r => (r[0] || '').toLowerCase() === email.toLowerCase())
    .map(r => ({ index: Number(r[1] || 0), role: r[2] === 'assistant' ? 'assistant' as const : 'user' as const, content: r[3] || '' }))
    .filter(r => r.content)
    .sort((a, b) => a.index - b.index);
  return mine.map(({ role, content }) => ({ role, content }));
}

export async function saveChat(email: string, messages: StoredChatMsg[]): Promise<void> {
  const id = await getChatSheetId(true);
  if (!id) throw new Error('Chat storage unavailable');
  const data = await api(`/${id}/values/${CHAT_TAB}!A2:E`) as { values?: string[][] };
  const others = (data.values || []).filter(r => (r[0] || '').toLowerCase() !== email.toLowerCase() && (r[0] || '').trim());
  const now = new Date().toISOString();
  const mine = messages.slice(-MAX_MESSAGES).map((m, i) => [email.toLowerCase(), String(i), m.role, m.content, now]);
  await api(`/${id}/values/${CHAT_TAB}!A2:E:clear`, { method: 'POST', body: '{}' });
  const rows = [...others, ...mine];
  if (rows.length) {
    await api(`/${id}/values/${CHAT_TAB}!A2?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ range: `${CHAT_TAB}!A2`, majorDimension: 'ROWS', values: rows }),
    });
  }
}
