import { app } from './app.js';
import { config, isWhatsappConfigured, isOpenAiConfigured } from './config.js';
import * as orders from './orders.js';
import { startReconciling } from './flow.js';
import { checkKey } from './openai.js';

app.listen(config.port, async () => {
  console.log(`Mudawwarah voice agent listening on :${config.port} (tenant ${config.mdawra.tenant}, payment ${config.payment.provider})`);
  if (!isWhatsappConfigured()) console.warn('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — replies will not be delivered');
  if (!config.whatsapp.appSecret) console.warn('WHATSAPP_APP_SECRET not set — incoming webhooks are NOT checked to be from Meta; set it before going live');
  if (!config.whatsapp.verifyToken) console.warn('WHATSAPP_VERIFY_TOKEN not set — Meta cannot verify the webhook address');
  if (!isOpenAiConfigured()) console.warn('OPENAI_API_KEY not set — voice notes cannot be transcribed');
  if (!orders.teamIsAlerted()) console.warn('KITCHEN_WHATSAPP_NUMBER not set — complaints, "talk to our team" and "order not received" alert nobody; customers are given the restaurant phone from the website settings instead');
  orders.startPolling();
  startReconciling();
  // A set but rejected key is said at start, not found later by a customer getting "assistant offline".
  const ai = await checkKey();
  if (isOpenAiConfigured() && !ai.ok) console.error(`[startup] OpenAI refuses the key, every customer will get "assistant offline": ${ai.error}`);
});
