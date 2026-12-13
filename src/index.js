import { app } from './app.js';
import { config, isWhatsappConfigured, isOpenAiConfigured } from './config.js';
import * as orders from './orders.js';
import { startReconciling, recover } from './flow.js';
import { checkKey } from './openai.js';
import * as support from './support.js';

app.listen(config.port, async () => {
  console.log(`Mudawwarah voice agent listening on :${config.port} (tenant ${config.mdawra.tenant}, payment ${config.payment.provider})`);
  if (!isWhatsappConfigured()) console.warn('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — replies will not be delivered');
  if (!config.whatsapp.appSecret) console.error('WHATSAPP_APP_SECRET not set — every incoming webhook is refused (503) until it is: no message will be answered');
  if (config.menuPage.enabled && !config.menuPage.secret && !config.whatsapp.appSecret) console.warn('MENU_PAGE is on but neither MENU_LINK_SECRET nor WHATSAPP_APP_SECRET is set — the menu page is off');
  if (!config.dataDir) console.warn('DATA_DIR not set — conversations, tracked orders, unanswered messages and orders on their way to the website are kept in memory only and lost on a restart');
  if (!config.whatsapp.verifyToken) console.warn('WHATSAPP_VERIFY_TOKEN not set — Meta cannot verify the webhook address');
  if (!isOpenAiConfigured()) console.warn('OPENAI_API_KEY not set — voice notes cannot be transcribed');
  if (!orders.teamIsAlerted()) console.warn('KITCHEN_WHATSAPP_NUMBER not set — complaints, "talk to our team" and "order not received" alert nobody; customers are given the restaurant phone from the website settings instead');
  orders.startPolling();
  startReconciling();
  // What a restart cut off (needs DATA_DIR): orders that were being sent, messages that were waiting.
  recover()
    .then((found) => {
      if (found.ordersToCheck || found.replayed || found.askedAgain) console.log(`[startup] picked up after the restart: ${found.ordersToCheck} order(s) to check, ${found.replayed} message(s) handled now, ${found.askedAgain} customer(s) asked to send again`);
    })
    .catch((error) => console.error('[startup] could not pick up after the restart', error.message));
  // Copies for the dashboard's inbox that were still waiting when the service stopped.
  const inboxCopies = support.resume();
  if (inboxCopies) console.log(`[startup] ${inboxCopies} inbox copy(ies) from before the restart are being sent`);
  // A set but rejected key is said at start, not found later by a customer getting "assistant offline".
  const ai = await checkKey();
  if (isOpenAiConfigured() && !ai.ok) console.error(`[startup] OpenAI refuses the key, every customer will get "assistant offline": ${ai.error}`);
});
