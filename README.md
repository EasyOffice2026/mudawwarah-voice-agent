# Mudawwarah WhatsApp Voice Sales Agent

A standalone WhatsApp sales agent for Mudawwarah restaurant. Customers send voice notes (or text) in Kuwaiti/Gulf Arabic, Arabic or English; the agent knows the complete live menu with prices, sells, takes the order, sends a payment link, forwards the order to the kitchen and follows up until the customer has rated the food and service.

It runs next to the existing Mdawra ordering platform and talks to it only through its public API (`/categories`, `/settings`, `/pickup-locations`, `/zones`, `/promotions`, `/orders`, `/orders/track/:id`) — no shared database.

## Customer journey

| Step | What happens |
| --- | --- |
| Voice note arrives | Downloaded from Meta, transcribed with OpenAI (gpt-4o-mini-transcribe; Arabic/English, never translated). |
| Selling | The agent (OpenAI, strict JSON output) answers from the live catalogue: describes items, states prices, suggests one relevant extra, asks for required options (size, sauce…). It can only reference catalogue numbers/option codes, and every item, option and price is validated server-side. Asked for pictures, it sends up to three menu photos captioned with name and price. Repeating an item updates its quantity instead of adding a duplicate. Nothing enters the cart unasked: a new item is added only when the customer's message names it (in English or Arabic, a letter off is fine) or answers what was just said ("yes"); otherwise the model is asked again, and whatever it still adds is left out and the customer is told how to get it. |
| Menu | "Menu" sends the best menu the number can show, in this order: Meta's catalogue (photos and a cart inside WhatsApp; needs `WHATSAPP_CATALOG_ID`: a catalogue in Commerce Manager, filled from the feed `/catalog/feed.csv` and connected to the number's WhatsApp account. A menu of up to 30 items is one message with its categories; a longer one is a single "View catalog" button that opens every item, because one product message stops at 30 items); the menu page (photos and a cart, but a link, so WhatsApp opens it in the phone's browser: Meta has no setting for opening it inside the chat); the order form (needs a form Meta lets the account send); and the menu in the chat: every category with its items and prices as text, then a "Categories" list for tapping an item, which sends its photo and adds it. The last one needs nothing from Meta and never leaves WhatsApp, and it is also what the customer gets when Meta refuses the catalogue or the form. To keep the menu inside WhatsApp before Meta approves the catalogue, set `MENU_PAGE=false`. A dish the website lists twice (a second item with the same English name and price, as in "Picks for you") is shown once on WhatsApp, in its own category; the website is not changed. |
| Order details | Name, delivery/pickup, Kuwait address (area, block, street, building), payment method — collected conversationally, one or two questions at a time. A WhatsApp location pin is accepted: it is sent to Mdawra as `deliveryLat`/`deliveryLng` and to the kitchen as a Google Maps link. Stickers and files get a short "text, voice or location" reply. An area written one letter off its name on the website ("Sabah Al Ahmed", "Salmia") is still that area; "which areas do you deliver to?" gets the whole list from the website, by branch. |
| Promo codes | A code the customer gives is checked against the codes running on the website (`/promotions`) and confirmed or refused in fixed words, never by the model. The summary shows what it takes off; a code below its minimum order is explained and left out. The website prices the real order. `PROMO_CODES=false` turns this off. |
| Finalise | The system shows the exact order from the real cart (items, discount, delivery fee, address, notes, payment and the **total**, worked out the way the website charges it, including an area's per-block delivery fee) with **Confirm order** / **Change something** buttons. Only a confirmation (button or "yes") creates it through the Mdawra API (`channel: WHATSAPP`); any change after the review triggers a new review. |
| Payment | With `PAYMENT_PROVIDER=website` (how the restaurant is paid today) the order is placed through the website, which answers with its own payment page for that order (Tap: KNET / cards / Apple Pay). That link is sent in the chat; the website keeps the order from the kitchen until it is paid, and so does this service. Only the ways to pay the restaurant has switched on are offered, and nothing falls back to cash. A MyFatoorah link made here (`myfatoorah`) and cash / card on delivery are also supported. |
| Kitchen | The order appears in the Mdawra admin orders panel as usual; optionally a summary is also sent to `KITCHEN_WHATSAPP_NUMBER`. |
| Team | "Talk to our team", a complaint or "order not received" alerts `KITCHEN_WHATSAPP_NUMBER`. Without that number nobody is alerted, so the customer is given the restaurant's phone (`contactPhone` in the website settings) instead of "someone will get back to you". When that phone is the number the bot itself answers on, the message says a normal phone call is meant (tapped in WhatsApp, the number would call the bot). |
| Foreign numbers | The website takes orders for Kuwait mobile numbers only. A customer writing from a foreign WhatsApp number is asked for a Kuwait mobile; the order carries it, and the WhatsApp number goes in the order notes. |
| Status updates | The service polls the order status; the customer is told when the kitchen confirms, when it is being prepared, when it is ready / on its way and when delivered. |
| Receipt | On delivery (or ready-for-pickup) the customer gets Yes/No buttons to confirm receipt; a "not received" answer alerts the kitchen immediately. |
| Feedback | 1–5 rating (typed, spoken or as stars), then free-text comments on the food, delivery and service. A customer who orders again instead of answering is served: only a short answer that is a rating counts as one, they are reminded once, and a tap or a cart ends the questions. Stored in `DATA_DIR/feedback.json`, forwarded to the kitchen number, and available at `GET /feedback` (Bearer `ADMIN_TOKEN`). |
| Menu changes | An item that sells out or leaves the menu while it is in a cart is taken off, the customer is told, and the order is shown again before anything is placed. An item that needs a choice (a required sauce or size) is never put in the cart without it, whichever way it was picked. |
| Slow or silent website | Menu, settings, areas and codes are kept for `MENU_CACHE_SECONDS` and the last copy is used while the website does not answer. An order is given two minutes; if the website still has not answered, the customer is told the order could not be confirmed and to check before sending it again, never "try again" (it may have gone through). |

Replies are sent as text. Set `VOICE_REPLIES=true` to also answer voice notes with a spoken voice note (OpenAI TTS, OGG/Opus).

## Run locally

```bash
npm install
cp .env.example .env   # fill in the values
npm run dev            # http://localhost:4100
npm test
```

`GET /health` shows which integrations are configured.

## Configuration

| Variable | Purpose |
| --- | --- |
| `MDAWRA_API_URL`, `MDAWRA_TENANT` | The Mdawra backend and tenant slug (`https://mudawwrah-website.onrender.com/api`, `mdawra`). |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | Meta WhatsApp Cloud API. Point the app's webhook at `https://<host>/webhook` and subscribe to `messages`. |
| `OPENAI_API_KEY` | Transcription, sales agent and TTS. `CHAT_MODEL`, `TRANSCRIBE_MODEL`, `TTS_MODEL`, `TTS_VOICE`, `VOICE_REPLIES` tune it. |
| `PAYMENT_PROVIDER` | `website`: the restaurant's website takes the payment on its own page (Tap); no gateway key is kept here. Or `myfatoorah` (needs `MYFATOORAH_API_KEY`, `MYFATOORAH_BASE_URL` — use `https://api.myfatoorah.com` in production), `mock` for demos, or `none`. |
| `PUBLIC_URL` | Public base URL of this service; payment callbacks return to `PUBLIC_URL/payments/callback`. |
| `KITCHEN_WHATSAPP_NUMBER` | Optional WhatsApp number that receives new orders, payment confirmations, complaints, "talk to our team" requests and feedback. `/health` shows `team: false` without it. Meta delivers these notices only while that number has written to the bot in the last 24 hours (send it any message once a day), until an approved message template is used. |
| `BRANCH_LOCATIONS` | Corrects where a pickup branch is without a code change: `Branch name=location`, several separated by `\|`. The name is the branch's English name on the website. `lat,lng`, or the long address of the branch's Google Maps page (its `!3d…!4d…` position is used), is sent as a WhatsApp map pin under the branch's own name; any other https link is sent as a link. Without an entry the built-in link for the branch is used, or a Google Maps search for its address. |
| `PROMO_CODES` | `false` stops promo codes being taken on WhatsApp (default: on, using the website's running codes). |
| `ORDER_POLL_SECONDS` | How often order status is checked (default 30). |
| `DATA_DIR` | Directory for `sessions.json`, `orders.json`, `feedback.json` so a restart loses nothing. |
| `ADMIN_TOKEN` | Protects `GET /feedback`. |
| `MESSAGES_PER_HOUR`, `MAX_VOICE_KB` | Cost guards (defaults 60 and 1024). A number that sends more than 60 messages in an hour gets one "pausing" notice, and its further messages are dropped without any OpenAI call until the hour has room. A voice note over 1 MB (about eight minutes) is not transcribed; the customer is asked for a shorter one. Also set a monthly spend limit in the OpenAI dashboard: these guard one number, not the whole bill. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_ORDER_FLOW_ID`, `WHATSAPP_ORDER_FLOW_MODE` | The WhatsApp order form (`npm run flow:sync`); `draft` mode until Meta allows publishing. |
| `WHATSAPP_CATALOG_ID`, `WHATSAPP_CATALOG_TOKEN`, `CATALOG_SITE_URL` | The WhatsApp catalogue (`npm run catalog:sync`). |
| `MENU_PAGE`, `MENU_LINK_SECRET` | The web menu page sent as a link in the chat (photos, quantities, each item's sauces and extras, cart); needs an https `PUBLIC_URL`. The link opens the phone's browser. `MENU_PAGE=false` keeps the menu inside WhatsApp: the whole menu as text plus the category list (see "Menu" above). |

## Deploy

`render.yaml` defines a Render web service on the **free** instance. Two limits come with it:

- **It sleeps after 15 idle minutes**, and the next message waits about a minute for it to wake. Fix: a free monitor (UptimeRobot or cron-job.org) calling `https://<service>.onrender.com/ping` every 10 minutes. `/ping` calls nothing outside, so it costs no OpenAI or Meta request. One service awake all month uses about 744 of the 750 free instance hours a Render workspace gets, so keep only this service awake.
- **It has no disk.** Conversations in progress, the orders being tracked for status messages, and feedback are kept in memory, so a restart or a deploy loses them. The orders themselves are safe in the restaurant's admin panel; what is lost is a half-finished chat (the customer starts again) and the status messages for orders placed before the restart. Deploy when the restaurant is closed.

On a paid plan: set `plan: starter`, add a disk at `/var/data` and `DATA_DIR=/var/data`, and nothing is lost on a restart.

1. Render → **New → Blueprint** → connect this repository → it reads `render.yaml`.
2. Enter the variables marked `sync: false`: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `OPENAI_API_KEY`, `KITCHEN_WHATSAPP_NUMBER`. Leave `PUBLIC_URL` for step 4. `ADMIN_TOKEN` is generated. Then bring over **everything else** from the `.env` that works today, not only these: service → **Environment → Add from .env** → paste the file. That carries the order form (`WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_ORDER_FLOW_ID`, `WHATSAPP_ORDER_FLOW_MODE`), the catalogue (`WHATSAPP_CATALOG_ID`, `WHATSAPP_CATALOG_TOKEN`, `CATALOG_SITE_URL`), the menu page (`MENU_PAGE`, `MENU_LINK_SECRET`) and the voice settings (`VOICE_REPLIES`, `TTS_VOICE`, the model names). Before saving, delete `PORT` (Render sets it), `DATA_DIR` (no disk on the free plan) and `PUBLIC_URL` (the local one is the temporary tunnel). Compare the list with `.env.example`: every name there that has a value in your `.env` should now be in Render.
3. Deploy. Open `https://<service>.onrender.com/health`: WhatsApp and OpenAI must both be OK.
4. Set `PUBLIC_URL` to `https://<service>.onrender.com` and redeploy.
5. Meta app → WhatsApp → Configuration → Webhook: callback URL `https://<service>.onrender.com/webhook`, the same verify token, subscribed to `messages`. This replaces the temporary tunnel.
6. Send "hi" from an approved tester number. A reply proves the webhook.

Moving to the restaurant's own number later changes only `WHATSAPP_PHONE_NUMBER_ID` (and the token, if it is issued for another app): update them in Render and redeploy.

### The restaurant's own number

`npm run number` puts the number on the WhatsApp account from this folder, with the token already in `.env`:

| Step | Command | What happens |
|---|---|---|
| 1 | `npm run number -- status` | Lists the numbers on the account and where each one stands. |
| 2 | `npm run number -- add 96522008080 "Modawrah"` | Adds the number with the name customers see. No call or text yet. |
| 3 | `npm run number -- call 96522008080 --ready` | **Rings the phone at once**; a recorded voice reads six digits (`--arabic` for Arabic, `--sms` for a mobile). Without `--ready` it only explains, so the people at the phone can be told first. |
| 4 | `npm run number -- verify 96522008080 <six digits>` | Confirms the code. |
| 5 | `npm run number -- register 96522008080 <PIN>` | Switches the number on. The six-digit PIN is yours to choose; Meta asks for it if the number is ever moved. Prints the `WHATSAPP_PHONE_NUMBER_ID` to set in Render. |

Before the call: the number must not be in use in the WhatsApp or WhatsApp Business app (delete that account first), and a person must answer the line: no menu, queue or forwarding, and calls from abroad allowed. A business that Meta has not verified may hold two numbers in all; "Phone numbers count exceeded limit per business" means one has to be deleted in WhatsApp Manager first.

## Layout

```
src/
  app.js       Express app: webhook, payment callback, feedback API
  index.js     Entry point (listen + start order polling)
  flow.js      One inbound message → transcription → agent → order / after-sales
  agent.js     Catalogue, strict response schema, prompt, cart/detail validation
  orders.js    Tracked orders, kitchen alerts, status polling, receipt & feedback
  payment.js   Payment links: the website's own page, MyFatoorah, or a mock
  mdawra.js    Mdawra API client
  openai.js    Transcription / chat completions / TTS
  whatsapp.js  Meta Graph API client + webhook helpers
  sessions.js  Per-customer conversation state
  copy.js      Bilingual system messages
  config.js    Every environment variable, with its default
  branches.js  Pickup branches, opening hours and delivery zones from the website
  branchLocations.js  Map pins for the branches
  catalog.js   WhatsApp catalogue: product lists and the cart sent back
  orderFlow.js WhatsApp order form (Flow): the menu as a form, and its reply
  menuPage.js  The web menu page (photos + cart) and its signed links
scripts/
  sync-catalog.mjs     npm run catalog:sync — upload the menu to the WhatsApp catalogue
  sync-order-flow.mjs  npm run flow:sync — publish the order form, prints its ID
  check-syntax.mjs     npm run lint
```
