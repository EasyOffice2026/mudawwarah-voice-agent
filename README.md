# Mudawwarah WhatsApp Voice Sales Agent

A standalone WhatsApp sales agent for Mudawwarah restaurant. Customers send voice notes (or text) in Kuwaiti/Gulf Arabic, Arabic or English; the agent knows the complete live menu with prices, sells, takes the order, sends a payment link, forwards the order to the kitchen and follows up until the customer has rated the food and service.

It runs next to the existing Mdawra ordering platform and talks to it only through its public API (`/categories`, `/settings`, `/pickup-locations`, `/zones`, `/promotions`, `/orders`, `/orders/track/:id`) — no shared database.

## Customer journey

| Step | What happens |
| --- | --- |
| Voice note arrives | Downloaded from Meta, transcribed with OpenAI (gpt-4o-mini-transcribe; Arabic/English, never translated). |
| Selling | The agent (OpenAI, strict JSON output) answers from the live catalogue: describes items, states prices, suggests one relevant extra, asks for required options (size, sauce…). It can only reference catalogue numbers/option codes, and every item, option and price is validated server-side. Asked for pictures, it sends up to three menu photos captioned with name and price. Repeating an item updates its quantity instead of adding a duplicate. Nothing enters the cart unasked: a new item is added only when the customer's message names it (in English or Arabic, a letter off is fine) or answers what was just said ("yes"); otherwise the model is asked again, and whatever it still adds is left out and the customer is told how to get it. The model does no sums for the customer: after every change to the cart the system adds the cart and its subtotal, worked out from the cart, and a sentence of the model's reply that states a subtotal or a total is left out. Emptying the cart is answered with one fixed line. |
| Menu | "Menu" sends the best menu the number can show, in this order: Meta's catalogue (photos and a cart inside WhatsApp; needs `WHATSAPP_CATALOG_ID`: a catalogue in Commerce Manager, filled from the feed `/catalog/feed.csv` and connected to the number's WhatsApp account. A menu of up to 30 items is one message with its categories; a longer one needs more than one, because one product message stops at 30 items: the first is headed "Modawrah menu" and the next ones are named after what they hold (today "Drinks"; Ice Cream is not sold on WhatsApp, see `MENU_HIDDEN_CATEGORIES`), never "1/2" and "2/2", and WhatsApp keeps one cart for all of them. `WHATSAPP_CATALOG_BUTTON=1` sends a single "View catalog" button instead, but the restaurant's order is lost there: WhatsApp draws that screen in its own order and Meta offers no setting for it); the menu page (photos and a cart, but a link, so WhatsApp opens it in the phone's browser: Meta has no setting for opening it inside the chat); the order form (needs a form Meta lets the account send); and the menu in the chat: every category with its items and prices as text, then a "Categories" list for tapping an item, which sends its photo and adds it. The last one needs nothing from Meta and never leaves WhatsApp, and it is also what the customer gets when Meta refuses the catalogue or the form. To keep the menu inside WhatsApp before Meta approves the catalogue, set `MENU_PAGE=false`. A dish the website lists twice (a second item for it in a featured row such as "Picks for you") is shown once on WhatsApp, in its own category, when something says the two items are the same dish: they carry the same till product id (`foodicsProductId`), or an alias names one as a copy of the other (the four dishes "Picks for you" repeats today are listed in `src/menuCopies.js`; `MENU_ALIASES` replaces that list). Items that only share a name and a price stay two dishes. A cart that still holds the hidden copy (WhatsApp's cart, the menu page, the order form, a saved chat) orders the dish that is shown. The website is not changed. Every menu here (product messages, the feed, the menu page, the order form, the chat menu) lists the categories in the website's order (its `displayOrder`) with Drinks and Ice Cream moved to the bottom, as the restaurant asked; the items inside a category keep the website's order (`src/menuOrder.js`, `MENU_LAST_CATEGORIES`). The "View catalog" screen (only with `WHATSAPP_CATALOG_BUTTON=1`) does not follow it: tested on a phone on 2026-12-14, it showed the items in a mixed order. |
| Order details | Name, delivery/pickup, Kuwait address (area, block, street, building), payment method — collected conversationally, one or two questions at a time. A WhatsApp location pin is accepted: it is sent to Mdawra as `deliveryLat`/`deliveryLng` (the website's driver page opens directions to it) and to the kitchen as a Google Maps link. A pin stands in for block and street (`PIN_REPLACES_ADDRESS`); the area and the house or building number are still asked for, in fixed words right after the pin, and then the summary follows. With `GOOGLE_MAPS_API_KEY` the area and street are read from the pin as well, the way the website's checkout does; a map name that is not one of the delivery areas is not taken, and nothing the customer typed is overwritten. Stickers and files get a short "text, voice or location" reply. An area written one letter off its name on the website ("Sabah Al Ahmed", "Salmia") is still that area; "which areas do you deliver to?" gets the whole list from the website, by branch. When the delivery area becomes known, the system states that area's delivery fee and minimum order (for an area that charges by block: once the block is known). If the customer names an area on the list and the model's answer says we do not deliver, the model is told so and answers again. |
| Promo codes | A code the customer gives is checked against the codes running on the website (`/promotions`) and confirmed or refused in fixed words, never by the model. The summary shows what it takes off; a code below its minimum order is explained and left out. The website prices the real order. `PROMO_CODES=false` turns this off. |
| Finalise | The system shows the exact order from the real cart (items, discount, delivery fee, address, notes, payment and the **total**, worked out the way the website charges it, including an area's per-block delivery fee) with **Confirm order** / **Change something** buttons. Each summary has its own id, and what it showed (items, quantities, options, prices, fees, discount, total, where it goes, how it is paid) is kept with it. The buttons carry that id: a button under an older summary places nothing and leaves the newer summary as it is. A typed or spoken yes ("yes", "confirm", "نعم", "أكد"…) counts only as the direct answer to a summary: after any other reply, or with anything else in the message ("yes but…"), it goes to the agent, which can show the summary again but can never place an order. Before the order is sent everything is worked out again from the website; if a price, a fee, a discount or the total differs from the summary, nothing is sent and the new summary is shown with new buttons. A summary can be confirmed for `REVIEW_TTL_MINUTES` (30). A change to an order that was already summarised (another item, another address, or anything after "Change something") brings the new summary with new buttons at once, or says what now stops the order. The order is created through the Mdawra API with `utmSource: whatsapp`, `utmMedium: bot`, which the dashboard's order details show as its source. It is not sent with `channel: WHATSAPP`: the website ignores that field today, and when it reads it, such an order skips the online payment step and is held from Foodics, so a WhatsApp filter in the dashboard needs a website change first. |
| Payment | With `PAYMENT_PROVIDER=website` (how the restaurant is paid today) the order is placed through the website, which answers with its own payment page for that order (Tap). Where the restaurant takes Apple Pay, the order is sent as `APPLE_PAY`, which makes the website open Tap's page with every method the restaurant's Tap account has (KNET, cards, and Apple Pay on an iPhone, iPad or Mac that can use it); `KNET` would open the KNET page alone. The customer picks on that page, and the website records how they paid. The messages name the methods the restaurant has switched on ("KNET or Apple Pay"). Apple Pay also has to be switched on for the restaurant's account by Tap. That link is sent in the chat; the website keeps the order from the kitchen until it is paid, and so does this service. Only the ways to pay the restaurant has switched on are offered, and nothing falls back to cash: an online order with no usable payment page (and no `paymentStatus: PAID` from the website) is not confirmed to the customer, the kitchen gets no order notice, and the team is told to check it. The website's answer is also compared with the total the customer agreed to; a difference is told to the customer and the team. A MyFatoorah link made here (`myfatoorah`) and cash / card on delivery are also supported. When MyFatoorah cannot make the link, the order stays an unpaid online order ("link" tries again); the kitchen is told only after the gateway confirms the payment. |
| Order again | A customer with a last order gets an "Order again" row in the main menu; "same as last time", "repeat my order", "نفس الطلب", "نفس طلبي السابق", "نفس المرة الماضية" (on their own) or the model's "order_again" action do the same. The last order is the one the bot placed for that number, kept with the conversation (`lastOrder`: its lines with menu ids and options, the order type, branch, address and pin): the website gives the bot no orders by phone, and its tracking answer has item names only. The cart is rebuilt from today's menu and prices; an item sold out, off the menu or not sold on WhatsApp is left out and named, and so is an option the item no longer has. Last time's address or branch is asked about with buttons (same / another / the other way of ordering), never used without a yes; then the normal summary with its total and Confirm / Change follows. The model never rebuilds or lists the order itself. Without a last order: one line and the menu. |
| Kitchen | The order appears in the Mdawra admin orders panel as usual; optionally a summary is also sent to `KITCHEN_WHATSAPP_NUMBER`. |
| Team | "Talk to our team" (the menu row or the model's "human" action) is answered in fixed words, never the model's, and recorded in the inbox. With the inbox on (`SUPPORT_INBOX_KEY`): "I've passed your chat to our team, someone will reply here in this chat"; staff answer from Admin → Inbox. Without it: the restaurant's phone (`contactPhone` in the website settings) to call, or, when that phone is the number the bot itself answers on (a call to it reaches nobody), only whether the team was told. The bot never gives its own number as a phone to call, anywhere. Outside `TEAM_HOURS` the customer is told when the team is back. Asked again while the team already knows (until staff answer, at most 24 hours): "already told, coming", with at most one reminder to the team every 10 minutes. The model is told never to promise a call or a reply from staff, and a sentence of its own that does is left out. A complaint and "order not received" also alert `KITCHEN_WHATSAPP_NUMBER` when one is set; without it a complaint gives the restaurant's phone instead of "someone will get back to you". What the customer is told follows what happened to the alert: "I have passed this to the team" only when WhatsApp took it; the restaurant's phone when it refused it; and a correction when Meta later reports the alert was not delivered. The customer's and the team's messages never wait for each other. |
| Foreign numbers | The website takes orders for Kuwait mobile numbers only. A customer writing from a foreign WhatsApp number is asked for a Kuwait mobile; the order carries it, and the WhatsApp number goes in the order notes. |
| Status updates | The service polls the order status; the customer is told when the kitchen confirms, when it is being prepared, when it is ready / on its way and when delivered. What the website says about an order is recorded as soon as it is seen; each message about it is a notice of its own that is tried again (after 30 s, 1, 2, 5, 10, 20 and 30 minutes) when WhatsApp refuses it, so one failed message loses nothing. A status message that never got out is dropped when a newer status is known. Meta's delivery reports are matched to the message they are about: a notice reported as failed is sent again, unless the reason is one another try cannot fix (the 24-hour window is closed, the number cannot be reached). `GET /notices` (Bearer `ADMIN_TOKEN`) lists what is still waiting and what was given up on. "Where is my order" is always read from the website at that moment (`/orders/track`), never from memory or the model: the model is told to use the "order_status" action, and a sentence of its own that states an order's status or payment is replaced by the live answer. An order paid online that is not paid yet (still PENDING on the website, which confirms it when the payment arrives) reads "waiting for payment" with its payment link, never "waiting for the kitchen". |
| Receipt | On delivery (or ready-for-pickup) the customer gets Yes/No buttons to confirm receipt; a "not received" answer alerts the kitchen immediately. |
| Feedback | 1–5 rating (typed, spoken or as stars), then free-text comments on the food, delivery and service. A customer who orders again instead of answering is served: only a short answer that is a rating counts as one, they are reminded once, and a tap or a cart ends the questions. Stored in `DATA_DIR/feedback.json`, forwarded to the kitchen number, and available at `GET /feedback` (Bearer `ADMIN_TOKEN`). |
| Menu changes | An item that sells out or leaves the menu while it is in a cart is taken off, the customer is told, and the order is shown again before anything is placed. An item that needs a choice (a required sauce or size) is never put in the cart without it, whichever way it was picked. |
| Slow or silent website | Menu, settings, areas and codes are kept for `MENU_CACHE_SECONDS` and the last copy is used while the website does not answer, for at most `MENU_STALE_SECONDS` (15 minutes) after it was read. A list the website answers with counts as its answer, even an empty one ("no delivery areas set up": the flat fee applies). No answer is different: without the delivery areas no delivery order is accepted, without the branches no pickup, without the codes no order carrying a code, and a fee or price that is not a number stops the order too. The customer is told the restaurant's system cannot be reached and the cart is kept. An order is given two minutes; if the website still has not answered, the order may or may not exist, and it is never sent a second time on a guess: see "Orders the website did not answer" below. |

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
| `MDAWRA_API_URL`, `MDAWRA_TENANT` | The Mdawra backend and tenant slug (`https://mudawwrah-website.onrender.com/api`, `mdawra`). `MENU_CACHE_SECONDS` (120) and `MENU_STALE_SECONDS` (900): how long its answers are kept, and how long the last copy may still be used while it does not answer. |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | Meta WhatsApp Cloud API. Point the app's webhook at `https://<host>/webhook` and subscribe to `messages`. **`WHATSAPP_APP_SECRET` is required**: it is how a request is known to be from Meta, and without it the webhook refuses every request with 503 (Meta keeps the messages and sends them again once it is set). It is the "App secret" under App settings → Basic in the Meta app. |
| `OPENAI_API_KEY` | Transcription, sales agent and TTS. `CHAT_MODEL`, `TRANSCRIBE_MODEL`, `TTS_MODEL`, `TTS_VOICE`, `VOICE_REPLIES` tune it. |
| `PAYMENT_PROVIDER` | `website`: the restaurant's website takes the payment on its own page (Tap); no gateway key is kept here. Or `myfatoorah` (needs `MYFATOORAH_API_KEY`, `MYFATOORAH_BASE_URL` — use `https://api.myfatoorah.com` in production), `mock` for demos, or `none`. |
| `PUBLIC_URL` | Public base URL of this service; payment callbacks return to `PUBLIC_URL/payments/callback`. |
| `KITCHEN_WHATSAPP_NUMBER` | Optional WhatsApp number that receives new orders, payment confirmations, complaints, "talk to our team" requests and feedback. `/health` shows `team: false` without it. Meta delivers these notices only while that number has written to the bot in the last 24 hours (send it any message once a day), until an approved message template is used. |
| `BRANCH_LOCATIONS` | Corrects where a pickup branch is without a code change: `Branch=location`, several separated by `\|`. The branch is its id on the website or its order code there (`SAB`), which stay the same when the branch is renamed, or its English name, as before. `lat,lng` (whole numbers or decimals: `29,48` and `28.7587,48.0168` both work), or the long address of the branch's Google Maps page (its `!3d…!4d…` position is used), is sent as a WhatsApp map pin under the branch's own name; any other https link is sent as a link. Without an entry the built-in link for the branch is used, or a Google Maps search for its address. |
| `MENU_LAST_CATEGORIES` | Categories shown last on every WhatsApp menu, in the order given, by the website's category id or slug (comma-separated; names are not used, so renaming a category changes nothing). Empty: Drinks, then Ice Cream Modawrah. `none`: the website's order exactly. To change the order of the other categories, drag them in the website dashboard. |
| `MENU_HIDDEN_CATEGORIES` | Categories not sold on WhatsApp, by the website's category id or slug (comma-separated). Their items are left out of every WhatsApp menu, the catalogue feed (so Commerce Manager drops them at its next scheduled fetch) and the agent's menu, also where a featured row lists them; one still in an old WhatsApp cart is reported as no longer available. Empty: Ice Cream Modawrah, as the restaurant asked on 2026-12-15. `none`: show every category. The website keeps selling them. |
| `MENU_ALIASES` | Says which menu items are a second listing of another item: `copyId=dishId`, several separated by `\|`. The ids are the items' ids on the website. Empty: the list in `src/menuCopies.js` is used (Super MIX, Khalia Cinnabon, Pepsi, TURKI). Set: it is used instead of that list, so include the pairs from it that still hold; `none` means no item is a copy of another. `npm run menu:aliases` lists the items that share a name and a price as candidates, with a warning where their photos differ; check each pair, because two different dishes can share both. Set the same value wherever `npm run catalog:sync` is run, so the catalogue matches. |
| `PIN_REPLACES_ADDRESS` | A shared location pin replaces the street. The area and house or building number remain required, and so does the block if the delivery zone charges by block. `false` requires the full written address. On by default. |
| `GOOGLE_MAPS_API_KEY` | Optional. A Google Maps server key with the Geocoding API switched on: the area and street are read from a shared pin. The website's Maps key is a browser key and does not work from a server. |
| `PROMO_CODES` | `false` stops promo codes being taken on WhatsApp (default: on, using the website's running codes). |
| `ORDER_POLL_SECONDS` | How often order status is checked (default 30). |
| `DATA_DIR` | Directory for what must outlive a restart: `sessions.json`, `orders.json`, `checkouts.json`, `notices.json`, `inbox.log`, `feedback.json`, `complaints.json` (see "What survives a restart"). It must be on a disk that stays: on a host without one, leave it empty. |
| `INBOUND_REPLAY_MINUTES` | After a restart, a message that was waiting is still answered if it is at most this old (default 15); for an older one the customer is asked to send it again. |
| `SUPPORT_INBOX_KEY` | Switches on the support inbox in the website's dashboard (Admin → Inbox). Every chat message, complaint and "talk to our team" request is copied to the website (`POST /support/log`, retried while it does not answer; `/ready` shows `inboxCopies` waiting), and staff answers come back through `POST /support/reply` and leave from this number; `POST /support/release` hands the customer back to the bot. The same value as `WHATSAPP_BOT_KEY` on the website. Empty: off. |
| `SUPPORT_HOLD_MINUTES` | After a staff answer from the inbox the bot keeps quiet for that customer this long, or until handed back (default 30). Confirm / Change under an order summary still work meanwhile, and voice notes are still written out for staff. |
| `TEAM_HOURS` | When the team answers chats, in Kuwait time: day ranges with one window each, e.g. `Sat-Thu 10:00-23:00, Fri 14:00-23:00` (a day not named is a day off; `18:00-02:00` runs past midnight; `24h` is all day). Outside them "talk to our team" says when someone will reply ("back tomorrow at 14:00"). Empty (default): the team counts as always there. Read only from this variable (src/teamHours.js), not from the website, whose branch hours are the kitchen's. A value that cannot be read is logged and ignored. |
| `ADMIN_TOKEN` | Protects `GET /feedback`, `GET /complaints`, `GET /checkouts`, `GET /notices` and `POST /checkouts/:key/resolve`. |
| `REVIEW_TTL_MINUTES` | How long an order summary can be confirmed (default 30). |
| `ALLOW_VOLATILE_STORAGE` | `true` lets `/ready` say ready without a `DATA_DIR` (a local trial or a test). Leave it unset in production: there, no `DATA_DIR` means `/ready` answers 503 with `storage.volatile: true`. |
| `MDAWRA_IDEMPOTENT_ORDERS` | `true` only after the website honours `Idempotency-Key` (it does not today): unanswered orders are then sent again with the same key. |
| `MESSAGES_PER_HOUR`, `MAX_VOICE_KB` | Cost guards (defaults 60 and 1024). A number that sends more than 60 messages in an hour gets one "pausing" notice, and its further messages are dropped without any OpenAI call until the hour has room. A voice note over 1 MB (about eight minutes) is not transcribed; the customer is asked for a shorter one. Also set a monthly spend limit in the OpenAI dashboard: these guard one number, not the whole bill. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_ORDER_FLOW_ID`, `WHATSAPP_ORDER_FLOW_MODE` | The WhatsApp order form (`npm run flow:sync`); `draft` mode until Meta allows publishing. |
| `WHATSAPP_CATALOG_ID`, `WHATSAPP_CATALOG_TOKEN`, `CATALOG_SITE_URL` | The WhatsApp catalogue (`npm run catalog:sync`). |
| `MENU_PAGE`, `MENU_LINK_SECRET` | The web menu page sent as a link in the chat (photos, quantities, each item's sauces and extras, cart); needs an https `PUBLIC_URL` and a secret to seal its links with: `MENU_LINK_SECRET`, or else `WHATSAPP_APP_SECRET`. Without one, or with `MENU_PAGE=false`, there is no menu page and `/m/…` answers 404. A link is opaque (the customer's number is sealed inside it, not readable in the address), expires after 24 hours, and one press of "Send order" reaches the chat once however often the request arrives. Changing the secret ends every link already sent. The link opens the phone's browser. `MENU_PAGE=false` keeps the menu inside WhatsApp: the whole menu as text plus the category list (see "Menu" above). |

## Orders the website did not answer

Before an order is sent, the attempt is written to `DATA_DIR/checkouts.json` with its own key (a UUID), the order as it will be sent and the summary the customer agreed to. The key goes with the request as the `Idempotency-Key` header and as `clientReference` in the body, and the agreed total as `expectedTotal`. If the attempt cannot be written, nothing is sent.

| The website answers | What it means | What happens |
| --- | --- | --- |
| 201 with an order | Placed | The customer gets the confirmation or the payment link. |
| 4xx with its own message | Not placed | The customer gets the message and can confirm again. |
| 409 with `details.code` `PRICE_CHANGED` | Not placed: the website's total differs from the agreed one | The order is priced again from a fresh menu. If that gives the website's total, the new summary comes with new buttons and needs a new yes. If not (the two disagree on a price), the customer is told it was not placed and the team gets "PRICE CHECK"; no summary is shown that would only be refused again. |
| 409 `IDEMPOTENCY_IN_PROGRESS`, 422 `IDEMPOTENCY_KEY_REUSED` | An order with this key exists or is being made | **Unknown**, as below. |
| 502 "The payment page could not be opened" | Not placed (the website cancelled it) | The summary comes back with new buttons. |
| No answer in time, a dropped connection, 5xx, a gateway page, a 2xx that is not an order | **Unknown** | The customer is told not to send it again. The team number gets "CHECK NEEDED" with the customer, the total and the key. No other order is sent for that customer while this one is open: the button, a typed yes and the agent all get "still checking". |
| Order returned with a different total | **Staff review required** | The order may already be visible in Mdawra. The customer sees both amounts. The bot sends a staff alert instead of a payment link or preparation notice. The discrepancy is recorded in `GET /checkouts?all=true`. |

An unknown order is resolved in one of two ways:

1. **The team settles it** after looking in the dashboard: `GET /checkouts` lists the open ones; `POST /checkouts/<key>/resolve` with `{"placed": true, "orderId": "<id>"}` sends the customer the confirmation and starts the status messages, `{"placed": false}` tells the customer it did not go through. Both need `Authorization: Bearer <ADMIN_TOKEN>`. The order is read from the website first: when the website answers with another order, or one that carries another checkout's `clientReference`, the answer is 409 and the attempt stays open.
2. **The website is idempotent** (`MDAWRA_IDEMPOTENT_ORDERS=true`): the same request with the same key is sent again after 1, 2, 4 and 8 minutes until the website answers.

Keep idempotent retry switched off until the website that is live implements it (see below). Staff resolve outstanding attempts through the dashboard check. An unresolved attempt continues to block another checkout for that customer until its outcome is verified.

### What the website needs for this to be certain

These are changes to the website's backend (`POST /orders` and the tracking route), not to this service. The first three are written on the website's branch `feat/checkout-contract` (not live until it is merged and deployed):

| Change | Why | Status |
| --- | --- | --- |
| Honour `Idempotency-Key` on `POST /orders` (or `clientReference` without the header): a repeat answers with the first order (201, header `Idempotent-Replayed: true`, the same body including `paymentUrl`) and creates nothing; requests at the same moment make one order (a unique index); the same key with another request is refused with 422 `IDEMPOTENCY_KEY_REUSED`; a repeat while the first is still opening its payment page gets 409 `IDEMPOTENCY_IN_PROGRESS` | An unanswered order can be sent again safely. Once it is live and checked, set `MDAWRA_IDEMPOTENT_ORDERS=true`. | Branch `feat/checkout-contract` |
| Store `clientReference` on the order and show it on `GET /orders/track/:id` | A hand-settled order is checked to belong to this checkout. | Branch `feat/checkout-contract` |
| Accept `expectedTotal` and refuse a different total with 409 `{ details: { code: "PRICE_CHANGED", total, subtotal, deliveryFee, … } }`, making nothing | The price check and the order are one step: an order that is made always has the agreed total. | Branch `feat/checkout-contract` |
| `GET /orders/by-reference/:clientReference` (authenticated for this service) | "Did my order go through?" without sending the order again. Not needed once idempotent retry is on. | Not done |
| Add `paymentStatus` and `paymentUrl` to `GET /orders/track/:id` | Payment is read directly (today "paid" is inferred from the order leaving PENDING), and a lost payment link can be sent again. |
| Answer a payment-page failure with a code (`{"code": "PAYMENT_PAGE_UNAVAILABLE"}`) | Today the 502 is recognised by its wording. |

## What survives a restart

Everything below is written to `DATA_DIR`. Whether it survives depends only on whether that folder is on a disk that stays:

| | With `DATA_DIR` on a persistent disk (a local run, Render `starter` with a disk) | Without (Render `free`, as deployed today; Vercel) |
| --- | --- | --- |
| A message Meta delivered but the service had not answered yet | Written to `inbox.log` before Meta gets its 200. After a restart it is answered (if at most `INBOUND_REPLAY_MINUTES` old), in the order it arrived. | Lost: Meta got its 200 and will not send it again. The customer has to write again. |
| The same message delivered twice by Meta | Recognised by its id, also after a restart (ids are kept three days). | Recognised only while the service keeps running. |
| A message that was being handled when the service stopped | Done if the conversation was saved after it; handled again if nothing of it was saved; otherwise the customer is asked to send it again (handling it twice could add an item twice). | Lost. |
| An order that was on its way to the website | Kept as "unknown" with its key: the customer and the team are told after the restart, and nothing is sent a second time. | Forgotten: the customer may confirm again, and if the first request did arrive the order exists twice. **This is the one case where the missing disk can cost money.** |
| Orders being tracked for status messages, the cart and details of a chat in progress, the last order kept for "Order again" | Kept. | Lost; the orders themselves are safe on the website. |
| Messages still to be sent (a status update or team alert WhatsApp refused) | Kept and tried again. | Lost. |

Nothing here needs a database: one small instance with a disk is enough. Two instances at once would each keep their own files and answer the same customer twice, so the service must run as a single instance (as `render.yaml` does).

## Deploy

`render.yaml` defines a Render web service on the **free** instance. Two limits come with it:

- **It sleeps after 15 idle minutes**, and the next message waits about a minute for it to wake. Fix: a free monitor (UptimeRobot or cron-job.org) calling `https://<service>.onrender.com/ping` every 10 minutes. `/ping` calls nothing outside, so it costs no OpenAI or Meta request. One service awake all month uses about 744 of the 750 free instance hours a Render workspace gets, so keep only this service awake.
- **It has no disk.** Conversations in progress, the orders being tracked for status messages, and feedback are kept in memory, so a restart or a deploy loses them. The orders themselves are safe in the restaurant's admin panel; what is lost is a half-finished chat (the customer starts again) and the status messages for orders placed before the restart. Deploy when the restaurant is closed. The table under "What survives a restart" says exactly what is lost without a disk.

On a paid plan: set `plan: starter`, add a disk at `/var/data` and `DATA_DIR=/var/data`, and nothing is lost on a restart.

Three addresses say how the service is doing, and they answer different questions:

| Address | Question | Use |
| --- | --- | --- |
| `/ping` | Is the process up? Answers `ok`, calls nothing. | The host's health check (`healthCheckPath`) and the keep-awake monitor. Nothing else belongs here: the host restarts the service when it fails, and a restart fixes none of what the other two report. |
| `/ready` | Can it do its work right now? `webhook` (signing secret, verify token, sending credentials), `storage` (`durable`: is there a `DATA_DIR`; `writable`: can it be written; `volatile`: everything is in memory only, with the reason in `error`. Volatile storage is **not ready**, because an order on its way, a payment being waited on or a queued message would be lost on a restart, unless `ALLOW_VOLATILE_STORAGE=true` says this is a trial run) and `workers` (order status updates and the settling of uncertain orders, with what is waiting on them). 503 when any part is not ready. Calls nothing outside. | After a deploy, and for an alert. |
| `/health` | Do the outside services accept it? Asks OpenAI whether the key works. | After a deploy or a key change. |

The service is one long-running process: it answers the webhook first and handles the message after, and it runs timers (order status, uncertain orders, notices to send again). It therefore needs a host that keeps a process running, as a **single instance**. A platform that runs each request as a short-lived function (Vercel's serverless functions) stops the work when the webhook has been answered, runs no timers and has no disk, so it cannot carry this service as it is. `render.yaml` asks for Node 20 (`engines` in `package.json`: 20 or newer), so nothing newer than Node 20 offers may be used in the code.

1. Render → **New → Blueprint** → connect this repository → it reads `render.yaml`.
2. Enter the variables marked `sync: false`: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `OPENAI_API_KEY`, `KITCHEN_WHATSAPP_NUMBER`. Leave `PUBLIC_URL` for step 4. `ADMIN_TOKEN` is generated. Then bring over **everything else** from the `.env` that works today, not only these: service → **Environment → Add from .env** → paste the file. That carries the order form (`WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_ORDER_FLOW_ID`, `WHATSAPP_ORDER_FLOW_MODE`), the catalogue (`WHATSAPP_CATALOG_ID`, `WHATSAPP_CATALOG_TOKEN`, `CATALOG_SITE_URL`, `WHATSAPP_CATALOG_BUTTON`), the menu page (`MENU_PAGE`, `MENU_LINK_SECRET`) and the voice settings (`VOICE_REPLIES`, `TTS_VOICE`, the model names). Before saving, delete `PORT` (Render sets it), `DATA_DIR` (no disk on the free plan) and `PUBLIC_URL` (the local one is the temporary tunnel). Compare the list with `.env.example`: every name there that has a value in your `.env` should now be in Render.
3. Deploy. Open `https://<service>.onrender.com/health`: WhatsApp and OpenAI must both be OK. Then `https://<service>.onrender.com/ready`: `webhook`, `storage` and `workers` must each say `ready: true`.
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
  app.js       Express app: webhook, readiness, payment callback, feedback and uncertain-order API
  index.js     Entry point (listen + start order polling)
  flow.js      One inbound message → transcription → agent → order / after-sales
  agent.js     Catalogue, strict response schema, prompt, cart/detail validation
  orders.js    Tracked orders and what the website says about them, status polling, receipt & feedback
  payment.js   Payment links: the website's own page, MyFatoorah, or a mock
  mdawra.js    Mdawra API client
  openai.js    Transcription / chat completions / TTS
  whatsapp.js  Meta Graph API client + webhook helpers
  sessions.js  Per-customer conversation state
  storage.js   The files in DATA_DIR: atomic writes, the append-only log, the storage check
  inbox.js     Inbound messages, written down before the webhook answers; each id taken in once
  notices.js   Messages the service sends on its own (status updates, team alerts): retries and delivery reports
  checkouts.js Checkout attempts and their idempotency keys, written before each order is sent
  consent.js   What counts as a plain yes to an order summary (English and Arabic)
  copy.js      Bilingual system messages
  config.js    Every environment variable, with its default
  branches.js  Pickup branches, opening hours and delivery zones from the website
  branchLocations.js  Map pins for the branches
  menuOrder.js        The order of the menu: the website's, with Drinks and Ice Cream last
  menuCopies.js       Which menu items are the same dish (till product id, MENU_ALIASES), and what a hidden copy's id means
  catalog.js   WhatsApp catalogue: product lists and the cart sent back
  orderFlow.js WhatsApp order form (Flow): the menu as a form, and its reply
  menuPage.js  The web menu page (photos + cart) and its sealed, expiring links
scripts/
  sync-catalog.mjs     npm run catalog:sync — upload the menu to the WhatsApp catalogue
  sync-order-flow.mjs  npm run flow:sync — publish the order form, prints its ID
  menu-aliases.mjs     npm run menu:aliases — list items that share a name and a price, as candidates for MENU_ALIASES
  check-syntax.mjs     npm run lint
```
