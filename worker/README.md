# bmx-checkout Worker

`bmx-checkout.js` is the source of truth for the shop checkout Worker at
`bmx-checkout.andy-simmers.workers.dev`. It is **not** deployed automatically by a push.

## Deploying a change

1. Cloudflare dashboard > Workers & Pages > `bmx-checkout` > **Edit code**
2. Select all, paste in the whole of `bmx-checkout.js`, click **Deploy**
3. Commit the same file here so the repo and the live Worker match

Secrets (`SUMUP_API_KEY`, `SUMUP_MERCHANT_CODE`, `GOOGLE_CREDENTIALS`, `SHEET_ID`) and the
`ORDERS_KV` binding stay in the dashboard. Never put them in this file.

## One-off setup

- **Cron Trigger:** Settings > Triggers > add `*/15 * * * *`. Every 15 minutes this logs any
  paid order whose confirm step never ran (e.g. the parent closed the browser after paying).
- **Sheet row 1 headers (A to N):** Date, Name, Email, Product, Size, Colour, Rider Name,
  Race Number, Age, Amount, Payment Reference, SumUp Transaction, Status, Bundle
- **Kit rows:** one row per garment so sizes can be counted for the supplier. A bundle is three
  rows (jersey, pants or shorts, gloves): the bundle price is on the first, the others show
  £0.00, and the Bundle column names the bundle on all three.

## Confirmation emails (Resend)

Off until `RESEND_API_KEY` is set. To switch on:

1. In Resend (the same account as My BMX Season is fine): Domains > Add `merseysidebmx.co.uk`,
   then add the DNS records it shows in Cloudflare DNS and wait for "Verified"
2. Resend > API Keys > create a key with "Sending access" for that domain
3. On the `bmx-checkout` Worker > Settings > Variables and Secrets, add:
   - `RESEND_API_KEY` (secret): the key
   - `EMAIL_FROM` (optional): defaults to `Merseyside BMX Club <shop@merseysidebmx.co.uk>`
   - `ORDER_NOTIFY_EMAIL` (optional): e.g. `merseysidebmx@gmail.com` to get a copy of every order

Replies go to merseysidebmx@gmail.com. An email failure is logged but never stops an order
being recorded.

## Products and prices

`PRODUCTS` at the top of the file sets the price charged and whether each product can be
ordered (`live`). Keep it in step with `PRICES` and `LIVE_PRODUCTS` in `shop.html`. The page's
prices are for display only.

## NRT team shop (`/nrt/*`)

The NRT website's `/shop` page uses this Worker too, on its own routes, with orders going
to a separate NRT Google Sheet. The club routes and club sheet are unaffected.

- **Who can order:** only families on the NRT sheet's `Riders` tab, using their personal
  code (Code, Parent Name, Email, Rider, Active). One row per rider; siblings share a code.
  Set Active to `No` to turn a rider off. Codes ignore case, spaces and dashes, and must be
  at least 6 letters or numbers.
- **Products:** black team kit (free, pants or shorts), red team jersey (£20), NRT race plate
  stickers (free). Prices are in `NRT_PRODUCTS`. Baskets with nothing to pay skip SumUp.
- **Limits:** one of each per rider per season, checked against the `Orders` tab. Set a row's
  Status to `CANCELLED` to let that rider order the item again.
- **Order windows:** `Settings` tab, `kit_open` and `stickers_open` (Yes/No). The Worker refuses
  orders while a window is closed. `preview_codes` lists codes that can order anyway, for testing.
  `season` is the season orders count against: bump it each autumn.
- **Orders tab:** the club's 14 columns, then Rider (the name on the Riders tab), Season and Item.

### One-off setup

1. Create a blank Google Sheet (e.g. "NRT Shop Orders") and share it as **Editor** with the
   service account email (the `client_email` in `GOOGLE_CREDENTIALS`, already on the club sheet)
2. On the `bmx-checkout` Worker > Settings > Variables and Secrets, add `NRT_SHEET_ID` (the long
   ID in the sheet's URL). Optional: `NRT_NOTIFY_EMAIL`, `NRT_EMAIL_FROM`, `NRT_SITE_URL`
3. Deploy this file. The first visit to the NRT shop adds the `Orders`, `Riders` and `Settings`
   tabs with their headers
