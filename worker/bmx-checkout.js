// Merseyside BMX Club: shop checkout Worker (bmx-checkout)
//
// This file is the source of truth for the Worker. To deploy, open the bmx-checkout
// Worker in the Cloudflare dashboard, choose "Edit code", replace everything with this
// file and click Deploy. See worker/README.md.
//
// Environment (set in the dashboard, never in this file):
//   SUMUP_API_KEY        SumUp API key (secret)
//   SUMUP_MERCHANT_CODE  SumUp merchant code (secret)
//   GOOGLE_CREDENTIALS   Google service account JSON as a string (secret)
//   SHEET_ID             Google Sheets spreadsheet ID
//   ORDERS_KV            KV namespace binding (BMX_ORDERS)
// Optional (order confirmation emails via Resend; no emails are sent without the key):
//   RESEND_API_KEY       Resend API key (secret)
//   EMAIL_FROM           e.g. "Merseyside BMX Club <shop@merseysidebmx.co.uk>" (domain must be verified in Resend)
//   ORDER_NOTIFY_EMAIL   address that gets a copy of every order, e.g. merseysidebmx@gmail.com
// NRT team shop (the /nrt/* routes, used by /shop on the NRT website):
//   NRT_SHEET_ID         Google Sheets ID of the NRT shop sheet (share it with the service account as Editor)
//   NRT_SITE_URL         optional, the NRT site's address if it moves to its own domain, e.g. https://merseysidenrt.co.uk
//   NRT_NOTIFY_EMAIL     optional, gets a copy of every NRT order, e.g. merseysidenrt@gmail.com
//   NRT_EMAIL_FROM       optional, defaults to "Merseyside BMX NRT <shop@merseysidebmx.co.uk>"

const CLUB_EMAIL = 'merseysidebmx@gmail.com';
const NRT_EMAIL  = 'merseysidenrt@gmail.com';

// ── PRODUCT CATALOGUE ─────────────────────────────────────────────
// Prices live here, not in the browser. Keep in step with PRICES in shop.html.
// live: false means the Worker refuses orders for that product.
// Kit products list the garments they include (parts). Bundles are several parts for one price.
const PRODUCTS = {
  stickers:      { name: 'Race Plate Stickers',          pence: 1250, live: true },
  jersey:        { name: 'Race Jersey',                  pence: 3000, live: true, parts: ['jersey'] },
  pants:         { name: 'Race Pants',                   pence: 5000, live: true, parts: ['pants'] },
  shorts:        { name: 'Race Shorts',                  pence: 4000, live: true, parts: ['shorts'] },
  gloves:        { name: 'Race Gloves',                  pence: 2000, live: true, parts: ['gloves'] },
  bundle_pants:  { name: 'Bundle: Jersey, Pants & Gloves',  pence: 7500, live: true, parts: ['jersey', 'pants', 'gloves'] },
  bundle_shorts: { name: 'Bundle: Jersey, Shorts & Gloves', pence: 6500, live: true, parts: ['jersey', 'shorts', 'gloves'] },
};

const STICKER_SIZES   = ['Small', 'Large'];
const STICKER_COLOURS = ['Yellow (Male/Open)', 'Blue (Female)', 'Red (Cruiser)'];
const WAIST_SIZES     = ['Youth 22"', 'Youth 24"', 'Youth 26"', 'Youth 28"', 'Adult 28"', 'Adult 30"', 'Adult 32"', 'Adult 34"', 'Adult 36"'];
const PARTS = {
  jersey: { name: 'Race Jersey', sizes: ['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult XS', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult 2XL', 'Adult 3XL'] },
  pants:  { name: 'Race Pants',  sizes: WAIST_SIZES },
  shorts: { name: 'Race Shorts', sizes: WAIST_SIZES },
  gloves: { name: 'Race Gloves', sizes: ['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult XS', 'Adult S', 'Adult M', 'Adult L', 'Adult XL'] },
};
const MAX_ITEMS       = 20;

const SITE_ORIGINS = [
  'https://merseysidebmx.co.uk',
  'https://www.merseysidebmx.co.uk',
  'https://merseyside-bmx-website.andy-simmers.workers.dev',
];
const DEFAULT_ORIGIN = 'https://merseysidebmx.co.uk';

const PENDING_TTL = 60 * 60 * 24 * 7;   // keep unconfirmed checkouts for 7 days
const DONE_TTL    = 60 * 60 * 24 * 90;  // remember logged orders for 90 days

// ── NRT TEAM SHOP ─────────────────────────────────────────────────
// Only families on the Riders tab of the NRT sheet can order, using their personal code.
// Each rider can order each item once per season (item below). Orders go to the NRT sheet.
// window: which order window (Settings tab) the product belongs to.
const NRT_PRODUCTS = {
  nrt_kit_pants:  { name: 'Black Team Kit: Jersey, Pants & Gloves',  pence: 0,    item: 'black_kit',  window: 'kit',      parts: ['jersey', 'pants', 'gloves'] },
  nrt_kit_shorts: { name: 'Black Team Kit: Jersey, Shorts & Gloves', pence: 0,    item: 'black_kit',  window: 'kit',      parts: ['jersey', 'shorts', 'gloves'] },
  nrt_red_jersey: { name: 'Red Team Jersey',                         pence: 2000, item: 'red_jersey', window: 'kit',      parts: ['jersey'] },
  nrt_stickers:   { name: 'NRT Race Plate Stickers',                 pence: 0,    item: 'stickers',   window: 'stickers' },
};
const NRT_ITEM_NAMES = { black_kit: 'black team kit', red_jersey: 'red team jersey', stickers: 'race plate stickers' };
const NRT_ORIGINS = ['https://merseyside-nrt-website.andy-simmers.workers.dev'];
const NRT_HOLD_TTL = 60 * 60;            // an unpaid basket holds its items for an hour
const NRT_MAX_FAILS = 20;                // wrong codes allowed per hour from one connection

// The tabs the NRT sheet needs. Missing tabs are added with these first rows.
const NRT_TABS = {
  Orders: [['Date', 'Name', 'Email', 'Product', 'Size', 'Colour', 'Rider Name', 'Race Number', 'Age', 'Amount',
            'Payment Reference', 'SumUp Transaction', 'Status', 'Bundle', 'Rider', 'Season', 'Item']],
  Riders: [['Code', 'Parent Name', 'Email', 'Rider', 'Active']],
  Settings: [
    ['Setting', 'Value', 'Notes'],
    ['season', String(racingYear()), 'Racing season orders count against. One black kit, red jersey and sticker set per rider per season.'],
    ['kit_open', 'No', 'Yes opens the kit order window (black kit and red jersey).'],
    ['stickers_open', 'No', 'Yes opens the race plate sticker order window.'],
    ['preview_codes', '', 'Personal codes that can order while windows are closed, for testing. Separate with commas.'],
  ],
};

export default {
  async fetch(request, env) {
    const url    = new URL(request.url);
    const origin = request.headers.get('origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': isAllowedOrigin(origin, env) ? origin : DEFAULT_ORIGIN,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    // NRT TEAM SHOP
    if (url.pathname.startsWith('/nrt/') && request.method === 'POST') {
      return handleNrt(url.pathname, request, env, cors, origin);
    }

    // CREATE CHECKOUT
    if (url.pathname === '/create-checkout' && request.method === 'POST') {
      try {
        const body = await request.json().catch(() => ({}));
        const rawItems = Array.isArray(body.items) ? body.items : [];
        if (!rawItems.length) return json({ error: 'Your basket is empty' }, 400, cors);
        if (rawItems.length > MAX_ITEMS) return json({ error: 'Too many items in one order' }, 400, cors);

        const customer = {
          name:  clean(body.customer?.name, 80),
          email: clean(body.customer?.email, 120),
        };
        if (!customer.name) return json({ error: 'Please enter your name' }, 400, cors);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return json({ error: 'Please enter a valid email address' }, 400, cors);

        const items = [];
        for (const raw of rawItems) {
          const result = validateItem(raw);
          if (result.error) return json({ error: result.error }, 400, cors);
          items.push(result.item);
        }

        const totalPence = items.reduce((s, i) => s + i.pence, 0);
        const ref        = 'BMX-' + Date.now() + '-' + crypto.randomUUID().slice(0, 6);
        const siteOrigin = isSiteOrigin(origin) ? origin : DEFAULT_ORIGIN;
        const description = checkoutDescription(customer.name, items, ref);

        const res = await fetch('https://api.sumup.com/v0.1/checkouts', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + env.SUMUP_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            checkout_reference: ref,
            amount: totalPence / 100,
            currency: 'GBP',
            merchant_code: env.SUMUP_MERCHANT_CODE,
            description,
            redirect_url: siteOrigin + '/shop.html?order=' + ref + '&status=success',
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          console.error('SumUp error:', JSON.stringify(data));
          return json({ error: 'The payment provider could not start the payment' }, 502, cors);
        }

        await env.ORDERS_KV.put(
          'pending:' + ref,
          JSON.stringify({ ref, sumupId: data.id, items, customer, totalPence, created: new Date().toISOString() }),
          { expirationTtl: PENDING_TTL }
        );

        return json({ id: data.id, ref }, 200, cors);

      } catch (e) {
        console.error('Checkout exception:', e.message);
        return json({ error: 'Something went wrong starting the payment' }, 500, cors);
      }
    }

    // CONFIRM ORDER
    if (url.pathname === '/confirm-order' && request.method === 'POST') {
      try {
        const body = await request.json().catch(() => ({}));
        const ref  = typeof body.ref === 'string' ? body.ref : '';
        if (!/^BMX-[0-9]+(-[0-9a-f]{6})?$/.test(ref)) return json({ error: 'Invalid order reference' }, 400, cors);

        const status = await confirmOrder(env, ref);
        return json({ status }, 200, cors);

      } catch (e) {
        console.error('Confirm exception:', e.message);
        return json({ error: 'Could not confirm the order' }, 500, cors);
      }
    }

    return new Response('Not found', { status: 404 });
  },

  // Safety net: if a parent pays but closes the browser before the confirm step,
  // this picks the order up and logs it. Needs a Cron Trigger on the Worker
  // (dashboard > bmx-checkout > Settings > Triggers), e.g. every 15 minutes.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sweepPending(env));
  },
};

// Checks SumUp and logs a paid order to the Sheet exactly once.
// Returns 'PAID', the SumUp status (e.g. 'PENDING', 'FAILED') or 'NOT_FOUND'.
async function confirmOrder(env, ref) {
  if (await env.ORDERS_KV.get('done:' + ref)) return 'PAID';

  const pendingRaw = await env.ORDERS_KV.get('pending:' + ref);
  if (!pendingRaw) return 'NOT_FOUND';

  const pending = JSON.parse(pendingRaw);
  const res = await fetch('https://api.sumup.com/v0.1/checkouts/' + pending.sumupId, {
    headers: { 'Authorization': 'Bearer ' + env.SUMUP_API_KEY },
  });
  const data = await res.json().catch(() => ({}));
  if (data.status !== 'PAID') return data.status || 'UNKNOWN';

  // Claim the order before writing, so two confirm calls arriving together
  // don't both add rows: each writes its own token, and only the call whose
  // token is still there afterwards logs it. If the write fails, the claim is
  // cleared and the pending order stays, so the next confirm or sweep retries.
  if (await env.ORDERS_KV.get('done:' + ref)) return 'PAID';
  const token = crypto.randomUUID();
  await env.ORDERS_KV.put('done:' + ref, token, { expirationTtl: DONE_TTL });
  await new Promise(r => setTimeout(r, 250));
  if (await env.ORDERS_KV.get('done:' + ref) !== token) return 'PAID';
  try {
    const transactionCode = data.transaction_code || data.transactions?.[0]?.transaction_code || '';
    if (pending.shop === 'nrt') await logToNrtSheet(env, pending, transactionCode);
    else await logToSheets(env, pending, transactionCode);
  } catch (e) {
    await env.ORDERS_KV.delete('done:' + ref);
    throw e;
  }
  await env.ORDERS_KV.delete('pending:' + ref);

  // The order is safely logged by now, so an email failure must not fail the confirm
  try { await sendConfirmationEmail(env, pending); }
  catch (e) { console.error('Confirmation email failed for', ref, e.message); }

  return 'PAID';
}

async function sweepPending(env) {
  let cursor;
  do {
    const page = await env.ORDERS_KV.list({ prefix: 'pending:', cursor });
    for (const key of page.keys) {
      const ref = key.name.slice('pending:'.length);
      try { await confirmOrder(env, ref); }
      catch (e) { console.error('Sweep failed for', ref, e.message); }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ── VALIDATION ────────────────────────────────────────────────────
function validateItem(raw) {
  const type    = raw?.type;
  const product = PRODUCTS[type];
  if (!product) return { error: 'Unknown product' };
  if (!product.live) return { error: 'The ' + product.name + ' is not available to order right now' };

  const result = validateFields(raw.fields, product.parts);
  if (result.error) return result;
  return { item: { type, name: product.name, pence: product.pence, fields: result.fields } };
}

// The order form fields, shared by the club and NRT shops.
// No parts means race plate stickers; parts means kit, one size per garment.
function validateFields(f, parts) {
  f = f || {};
  const name = clean(f.name, 20);
  if (!name) return { error: 'Please enter the rider name' };

  let fields;
  if (!parts) {
    const size   = clean(f.size, 10);
    const colour = clean(f.colour, 30);
    const number = clean(f.number, 4);
    const age    = clean(f.age, 2);
    if (!STICKER_SIZES.includes(size))     return { error: 'Please choose a sticker size' };
    if (!STICKER_COLOURS.includes(colour)) return { error: 'Please choose a race category' };
    if (!/^\d{1,4}$/.test(number))         return { error: 'Please enter a valid race number' };
    if (!/^\d{1,2}$/.test(age))            return { error: 'Please enter a valid age' };
    fields = { size, colour, name, number, age };
  } else {
    // Kit: one size per garment in the product, e.g. a bundle needs jersey, pants and gloves sizes
    fields = { name, sizes: {} };
    for (const part of parts) {
      const size = clean(f.sizes?.[part], 12);
      if (!PARTS[part].sizes.includes(size)) return { error: 'Please choose a ' + part + ' size' };
      fields.sizes[part] = size;
    }
  }

  return { fields };
}

// Shown on the payment in the SumUp dashboard, e.g.
// "Pat Smith · 2x Race Plate Stickers, Bundle: Jersey, Pants & Gloves · BMX-1730000000000-ab12cd".
// Buyer name and what was bought only: rider names stay in the Sheet. The item list is
// shortened to keep the whole line within about 120 characters; the name and ref always fit.
function checkoutDescription(buyer, items, ref) {
  const counts = new Map();
  for (const i of items) counts.set(i.name, (counts.get(i.name) || 0) + 1);
  let what = [...counts].map(([n, c]) => (c > 1 ? c + 'x ' : '') + n).join(', ');
  const room = 120 - buyer.length - ref.length - 6;
  if (what.length > room) what = what.slice(0, Math.max(room - 3, 0)).trimEnd() + '...';
  return [buyer, what, ref].filter(Boolean).join(' · ');
}

// Trims, strips control characters and the · separator, and caps the length.
function clean(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f·]/g, '').trim().slice(0, max);
}

// Stops values like "=IMPORTXML(...)" being run as Sheet formulas.
function sheetSafe(v) {
  const s = String(v ?? '');
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

// ── GOOGLE SHEETS ─────────────────────────────────────────────────
// Row 1 headers (A to N): Date, Name, Email, Product, Size, Colour, Rider Name,
// Race Number, Age, Amount, Payment Reference, SumUp Transaction, Status, Bundle
//
// One row per garment, so sizes can be counted straight off the Sheet for the supplier.
// A bundle becomes three rows: the bundle price sits on the first, the others show £0.00,
// and the Bundle column names the bundle on all three.
async function logToSheets(env, order, transactionCode) {
  const creds = JSON.parse(env.GOOGLE_CREDENTIALS);
  const token = await getAccessToken(creds);
  const now   = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' });

  const row = (product, size, f, pence, bundle) => [
    now,
    sheetSafe(order.customer?.name),
    sheetSafe(order.customer?.email),
    product,
    sheetSafe(size),
    sheetSafe(f.colour),
    sheetSafe(f.name),
    f.number ? "'" + f.number : '',  // keep leading zeros: 001 must stay 001
    sheetSafe(f.age),
    '£' + (pence / 100).toFixed(2),
    order.ref,
    transactionCode,
    'PAID',
    bundle,
  ];

  const rows = [];
  for (const item of order.items) {
    const f = item.fields;
    if (!f.sizes) { rows.push(row(item.name, f.size, f, item.pence, '')); continue; }
    const parts  = Object.keys(f.sizes);
    const bundle = parts.length > 1 ? item.name : '';
    parts.forEach((part, i) => rows.push(row(PARTS[part]?.name || part, f.sizes[part], f, i === 0 ? item.pence : 0, bundle)));
  }

  const res = await fetch(
    'https://sheets.googleapis.com/v4/spreadsheets/' + env.SHEET_ID +
    '/values/Sheet1!A:N:append?valueInputOption=USER_ENTERED',
    {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: rows }),
    }
  );
  if (!res.ok) throw new Error('Sheets write failed: ' + await res.text());
}

// ── NRT TEAM SHOP ─────────────────────────────────────────────────
// POST /nrt/session          { code }                  → who the family is, their riders, what's open
// POST /nrt/create-checkout  { code, items, customer } → free order: logged now; paid: a SumUp checkout
// POST /nrt/confirm-order    { ref }                   → same as /confirm-order, for NRT references
async function handleNrt(path, request, env, cors, origin) {
  try {
    if (!env.NRT_SHEET_ID) return json({ error: 'The team shop is not set up yet' }, 503, cors);
    const body = await request.json().catch(() => ({}));

    if (path === '/nrt/confirm-order') {
      const ref = typeof body.ref === 'string' ? body.ref : '';
      if (!/^NRT-[0-9]+-[0-9a-f]{6}$/.test(ref)) return json({ error: 'Invalid order reference' }, 400, cors);
      return json({ status: await confirmOrder(env, ref) }, 200, cors);
    }
    if (path !== '/nrt/session' && path !== '/nrt/create-checkout') return new Response('Not found', { status: 404 });

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const failKey = 'nrt-fail:' + ip;
    const fails = parseInt(await env.ORDERS_KV.get(failKey) || '0', 10);
    if (fails >= NRT_MAX_FAILS) return json({ error: 'Too many attempts. Please try again in an hour.' }, 429, cors);

    const shop   = await loadNrtShop(env);
    const family = findFamily(shop, body.code);
    if (!family) {
      await env.ORDERS_KV.put(failKey, String(fails + 1), { expirationTtl: 60 * 60 });
      return json({ error: "That code wasn't recognised. Check your personal shop link, or ask the NRT team manager." }, 401, cors);
    }

    if (path === '/nrt/session') return json(await sessionView(env, shop, family), 200, cors);
    return await createNrtCheckout(env, shop, family, body, origin, cors);

  } catch (e) {
    console.error('NRT shop exception:', e.message);
    return json({ error: 'Something went wrong. Please try again.' }, 500, cors);
  }
}

async function createNrtCheckout(env, shop, family, body, origin, cors) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) return json({ error: 'Your basket is empty' }, 400, cors);
  if (rawItems.length > MAX_ITEMS) return json({ error: 'Too many items in one order' }, 400, cors);

  const customer = {
    name:  clean(body.customer?.name, 80),
    email: clean(body.customer?.email, 120),
  };
  if (!customer.name) return json({ error: 'Please enter your name' }, 400, cors);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return json({ error: 'Please enter a valid email address' }, 400, cors);

  const items = [];
  const seen  = new Set();
  for (const raw of rawItems) {
    const product = NRT_PRODUCTS[raw?.type];
    if (!product) return json({ error: 'Unknown product' }, 400, cors);
    if (!windowOpen(shop, family, product.window)) {
      return json({ error: 'The ' + (product.window === 'kit' ? 'kit' : 'sticker') + ' order window is closed' }, 400, cors);
    }
    const rider = family.riders.find(r => r === raw.rider);
    if (!rider) return json({ error: 'Please choose which rider this is for' }, 400, cors);

    const key = rider + '|' + product.item;
    const what = NRT_ITEM_NAMES[product.item];
    if (seen.has(key)) return json({ error: 'Your basket has more than one ' + what + ' for ' + rider + '. Each rider can order one.' }, 400, cors);
    seen.add(key);
    if (orderedItems(shop, rider).has(product.item)) {
      return json({ error: rider + ' has already ordered the ' + what + ' this season' }, 400, cors);
    }

    const result = validateFields(raw.fields, product.parts);
    if (result.error) return json({ error: result.error }, 400, cors);
    items.push({ type: raw.type, name: product.name, pence: product.pence, item: product.item, rider, fields: result.fields });
  }

  // Hold each rider's items while this order is paid for, so a second basket can't also
  // order them. The same family can start again straight away (e.g. after cancelling).
  for (const i of items) {
    const holder = await env.ORDERS_KV.get(holdKey(shop, i.rider, i.item));
    if (holder && holder !== family.code) {
      return json({ error: i.rider + "'s " + NRT_ITEM_NAMES[i.item] + ' is already in an order being placed. Please try again later.' }, 409, cors);
    }
  }
  for (const i of items) {
    await env.ORDERS_KV.put(holdKey(shop, i.rider, i.item), family.code, { expirationTtl: NRT_HOLD_TTL });
  }

  const totalPence = items.reduce((s, i) => s + i.pence, 0);
  const ref   = 'NRT-' + Date.now() + '-' + crypto.randomUUID().slice(0, 6);
  const order = { shop: 'nrt', ref, items, customer, totalPence, season: shop.season, created: new Date().toISOString() };

  // Nothing to pay: log it now
  if (totalPence === 0) {
    await logToNrtSheet(env, order, '');
    try { await sendConfirmationEmail(env, order); }
    catch (e) { console.error('Confirmation email failed for', ref, e.message); }
    return json({ ref, status: 'PAID' }, 200, cors);
  }

  const siteOrigin = nrtOrigins(env).includes(origin) || isLocalOrigin(origin) ? origin : NRT_ORIGINS[0];
  const res = await fetch('https://api.sumup.com/v0.1/checkouts', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.SUMUP_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      checkout_reference: ref,
      amount: totalPence / 100,
      currency: 'GBP',
      merchant_code: env.SUMUP_MERCHANT_CODE,
      description: checkoutDescription(customer.name, items.filter(i => i.pence > 0), ref),
      redirect_url: siteOrigin + '/shop?order=' + ref + '&status=success',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('SumUp error (NRT):', JSON.stringify(data));
    return json({ error: 'The payment provider could not start the payment' }, 502, cors);
  }

  await env.ORDERS_KV.put('pending:' + ref, JSON.stringify({ ...order, sumupId: data.id }), { expirationTtl: PENDING_TTL });
  return json({ id: data.id, ref }, 200, cors);
}

async function sessionView(env, shop, family) {
  const riders = [];
  for (const name of family.riders) {
    const done = orderedItems(shop, name);
    const ordered = {};
    for (const item of Object.keys(NRT_ITEM_NAMES)) {
      // Held by another family's basket counts as taken for now
      const holder = done.has(item) ? null : await env.ORDERS_KV.get(holdKey(shop, name, item));
      ordered[item] = done.has(item) || Boolean(holder && holder !== family.code);
    }
    riders.push({ name, ordered });
  }
  return {
    family: { name: family.name, email: family.email },
    season: shop.season,
    windows: { kit: windowOpen(shop, family, 'kit'), stickers: windowOpen(shop, family, 'stickers') },
    preview: family.preview && !(yes(shop.settings.kit_open) && yes(shop.settings.stickers_open)),
    riders,
  };
}

// Reads the Riders, Settings and Orders tabs in one go.
async function loadNrtShop(env) {
  const token = await getAccessToken(JSON.parse(env.GOOGLE_CREDENTIALS));
  await ensureNrtTabs(env, token);
  const ranges = ['Riders!A:E', 'Settings!A:B', 'Orders!A:Q'].map(r => 'ranges=' + encodeURIComponent(r)).join('&');
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + env.NRT_SHEET_ID + '/values:batchGet?' + ranges, {
    headers: { 'Authorization': 'Bearer ' + token },
  });
  if (!res.ok) throw new Error('NRT sheet read failed: ' + await res.text());
  const [riders, settings, orders] = (await res.json()).valueRanges.map(v => v.values || []);

  const settingsMap = {};
  for (const [k, v] of settings.slice(1)) if (k) settingsMap[String(k).trim().toLowerCase()] = String(v ?? '').trim();
  const season = settingsMap.season || String(racingYear());
  return { riders: table(riders), settings: settingsMap, orders: table(orders), season };
}

// Rows as objects keyed by the header row, so columns can be moved about.
function table(values) {
  const [head = [], ...rows] = values;
  const keys = head.map(h => String(h).trim());
  return rows.map(r => Object.fromEntries(keys.map((k, i) => [k, String(r[i] ?? '').trim()])));
}

// Codes ignore case, spaces and dashes: "kestrel-4821" matches "KESTREL 4821".
function normCode(c) { return String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function yes(v) { return /^(y|yes|true|1|open)$/i.test(String(v ?? '').trim()); }
function no(v) { return /^(n|no|false|0)$/i.test(String(v ?? '').trim()); }

function findFamily(shop, code) {
  const c = normCode(code);
  if (c.length < 6) return null;
  const rows = shop.riders.filter(r => normCode(r.Code) === c && r.Rider && !no(r.Active));
  if (!rows.length) return null;
  const preview = (shop.settings.preview_codes || '').split(',').map(normCode).includes(c);
  return {
    code: c,
    name: rows.find(r => r['Parent Name'])?.['Parent Name'] || '',
    email: rows.find(r => r.Email)?.Email || '',
    riders: [...new Set(rows.map(r => r.Rider))],
    preview,
  };
}

function windowOpen(shop, family, window) {
  return family.preview || yes(shop.settings[window + '_open']);
}

// What a rider has already ordered this season. Set Status to CANCELLED on the sheet to free an item up.
function orderedItems(shop, rider) {
  const done = new Set();
  for (const o of shop.orders) {
    if (o.Rider === rider && o.Season === String(shop.season) && o.Status.toUpperCase() !== 'CANCELLED' && o.Item) done.add(o.Item);
  }
  return done;
}

function holdKey(shop, rider, item) { return 'nrt-hold:' + shop.season + ':' + rider.toLowerCase() + ':' + item; }

// Adds any missing tab (Orders, Riders, Settings) with its first rows. Once per Worker start.
let nrtTabsReady = '';
async function ensureNrtTabs(env, token) {
  if (nrtTabsReady === env.NRT_SHEET_ID) return;
  const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + env.NRT_SHEET_ID;
  const auth = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
  const meta = await fetch(base + '?fields=sheets.properties.title', { headers: auth });
  if (!meta.ok) throw new Error('NRT sheet not reachable (is it shared with the service account?): ' + await meta.text());
  const have = new Set(((await meta.json()).sheets || []).map(s => s.properties.title));
  const missing = Object.keys(NRT_TABS).filter(t => !have.has(t));
  if (missing.length) {
    const add = await fetch(base + ':batchUpdate', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ requests: missing.map(title => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } })) }),
    });
    if (!add.ok) throw new Error('Could not add NRT tabs: ' + await add.text());
    const fill = await fetch(base + '/values:batchUpdate', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ valueInputOption: 'RAW', data: missing.map(t => ({ range: t + '!A1', values: NRT_TABS[t] })) }),
    });
    if (!fill.ok) throw new Error('Could not fill NRT tabs: ' + await fill.text());
  }
  nrtTabsReady = env.NRT_SHEET_ID;
}

// Same columns as the club sheet (A to N), then Rider, Season and Item (O to Q).
// Rider is the name on the Riders tab; Rider Name is what's printed on the kit or plate.
async function logToNrtSheet(env, order, transactionCode) {
  const token = await getAccessToken(JSON.parse(env.GOOGLE_CREDENTIALS));
  await ensureNrtTabs(env, token);
  const now = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' });

  const row = (item, product, size, pence, bundle) => {
    const f = item.fields;
    return [
      now,
      sheetSafe(order.customer?.name),
      sheetSafe(order.customer?.email),
      product,
      sheetSafe(size),
      sheetSafe(f.colour),
      sheetSafe(f.name),
      f.number ? "'" + f.number : '',
      sheetSafe(f.age),
      '£' + (pence / 100).toFixed(2),
      order.ref,
      item.pence > 0 ? transactionCode : '',
      item.pence > 0 ? 'PAID' : 'FREE',
      bundle,
      sheetSafe(item.rider),
      String(order.season),
      item.item,
    ];
  };

  const rows = [];
  for (const item of order.items) {
    const f = item.fields;
    if (!f.sizes) { rows.push(row(item, item.name, f.size, item.pence, '')); continue; }
    const parts  = Object.keys(f.sizes);
    const bundle = parts.length > 1 ? item.name : '';
    parts.forEach((part, i) => rows.push(row(item, (item.item === 'red_jersey' ? 'Red ' : 'Black ') + (PARTS[part]?.name || part), f.sizes[part], i === 0 ? item.pence : 0, bundle)));
  }

  const res = await fetch(
    'https://sheets.googleapis.com/v4/spreadsheets/' + env.NRT_SHEET_ID +
    '/values/Orders!A:Q:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS',
    {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: rows }),
    }
  );
  if (!res.ok) throw new Error('NRT sheet write failed: ' + await res.text());
}

// ── CONFIRMATION EMAIL ────────────────────────────────────────────
async function sendConfirmationEmail(env, order) {
  if (!env.RESEND_API_KEY) return;
  const nrt  = order.shop === 'nrt';
  const from = nrt
    ? env.NRT_EMAIL_FROM || 'Merseyside BMX NRT <shop@merseysidebmx.co.uk>'
    : env.EMAIL_FROM || 'Merseyside BMX Club <shop@merseysidebmx.co.uk>';
  const replyTo = nrt ? NRT_EMAIL : CLUB_EMAIL;
  const totalPence = order.items.reduce((s, i) => s + i.pence, 0);
  const td = 'padding:8px 10px;border-bottom:1px solid #ddd;vertical-align:top;';

  const rows = order.items.map(i => {
    const f = i.fields;
    const parts = [
      i.rider  && 'For: ' + i.rider,
      f.colour && 'Category: ' + f.colour,
      f.size   && 'Size: ' + f.size,
      ...Object.entries(f.sizes || {}).map(([p, s]) => (PARTS[p]?.name || p) + ' size: ' + s),
      f.name   && 'Rider name: ' + f.name,
      f.number && 'Race number: ' + f.number,
      f.age    && 'Age: ' + f.age,
    ].filter(Boolean).map(esc).join('<br>');
    return `<tr><td style="${td}"><strong>${esc(i.name)}</strong><br><span style="color:#555;font-size:13px">${parts}</span></td>` +
           `<td style="${td}text-align:right;white-space:nowrap">£${(i.pence / 100).toFixed(2)}</td></tr>`;
  }).join('');

  const brand   = nrt ? 'Merseyside BMX NRT' : 'Merseyside BMX Club';
  const logged  = nrt
    ? (totalPence > 0 ? 'Your payment has been received and your order is logged with the team.' : 'Your order is logged with the team.')
    : 'Your payment has been received and your order is logged with the club.';
  const whenReady = nrt
    ? "Kit is ordered from our supplier once the order window closes. We'll be in touch when it's ready to collect."
    : "Orders are placed with our supplier every quarter, with 3 to 5 weeks for delivery. We'll be in touch when your items are ready to collect at the track.";

  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#111">
  <div style="background:#0f0f0f;padding:16px 20px;border-bottom:4px solid #d42b2b">
    <span style="color:#fff;font-size:20px;font-weight:bold;letter-spacing:1px">${brand.toUpperCase()}</span>
  </div>
  <div style="padding:20px">
    <p>Hi ${esc(order.customer?.name || '')},</p>
    <p>Thanks for your order. ${logged}</p>
    <p><strong>Please check the details below.</strong> Everything is made exactly as entered, so if anything is wrong just reply to this email and we'll fix it before the order goes to our supplier.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:16px 0">
      ${rows}
      <tr><td style="padding:10px;text-align:right"><strong>Total</strong></td>
          <td style="padding:10px;text-align:right"><strong>£${(totalPence / 100).toFixed(2)}</strong></td></tr>
    </table>
    <p style="font-size:13px;color:#555">Order reference: ${esc(order.ref)}</p>
    <p>${whenReady}</p>
    <p>${brand}<br><a href="mailto:${replyTo}" style="color:#d42b2b">${replyTo}</a></p>
  </div>
</div>`;

  const payload = {
    from,
    to: [order.customer.email],
    reply_to: replyTo,
    subject: 'Your ' + brand + ' order (' + order.ref + ')',
    html,
  };
  const notify = nrt ? env.NRT_NOTIFY_EMAIL : env.ORDER_NOTIFY_EMAIL;
  if (notify) payload.bcc = [notify];

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error('Resend ' + res.status + ': ' + await res.text());
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Google tokens last an hour, so reuse one while it has at least 5 minutes left.
let cachedToken = null;
async function getAccessToken(creds) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.email === creds.client_email && cachedToken.exp > now + 300) return cachedToken.token;
  const token = await fetchAccessToken(creds, now);
  cachedToken = { token, email: creds.client_email, exp: now + 3600 };
  return token;
}

async function fetchAccessToken(creds, now) {
  const jwt = await signJWT(
    { alg: 'RS256', typ: 'JWT' },
    {
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    },
    creds.private_key
  );
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('Google auth failed: ' + JSON.stringify(data));
  return data.access_token;
}

async function signJWT(header, payload, pem) {
  const enc = new TextEncoder();
  const b64url = obj => btoa(unescape(encodeURIComponent(JSON.stringify(obj))))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  const unsigned = b64url(header) + '.' + b64url(payload);
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToArrayBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );
  const sig    = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const chars  = Array.from(new Uint8Array(sig), b => String.fromCharCode(b)).join('');
  const sigB64 = btoa(chars).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return unsigned + '.' + sigB64;
}

function pemToArrayBuffer(pem) {
  const b64  = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const bin  = atob(b64);
  const buf  = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
  return buf;
}

// ── HELPERS ───────────────────────────────────────────────────────
function isSiteOrigin(o) { return SITE_ORIGINS.includes(o); }
function isLocalOrigin(o) { return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o); }
function nrtOrigins(env) { return env.NRT_SITE_URL ? [...NRT_ORIGINS, env.NRT_SITE_URL.replace(/\/+$/, '')] : NRT_ORIGINS; }
function isAllowedOrigin(o, env) { return isSiteOrigin(o) || nrtOrigins(env).includes(o) || isLocalOrigin(o); }

// The racing year orders are for: from November, next season.
function racingYear() {
  const now = new Date();
  return now.getFullYear() + (now.getMonth() >= 10 ? 1 : 0);
}

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
