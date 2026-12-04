import { app } from './app.js';
import { config, isWhatsappConfigured, isOpenAiConfigured } from './config.js';
import * as orders from './orders.js';
import { checkKey } from './openai.js';

app.listen(config.port, async () => {
  console.log(`Mudawwarah voice agent listening on :${config.port} (tenant ${config.mdawra.tenant}, payment ${config.payment.provider})`);
  if (!isWhatsappConfigured()) console.warn('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — replies will not be delivered');
  if (!isOpenAiConfigured()) console.warn('OPENAI_API_KEY not set — voice notes cannot be transcribed');
  orders.startPolling();
  // A set but rejected key is said at start, not found later by a customer getting "assistant offline".
  const ai = await checkKey();
  if (isOpenAiConfigured() && !ai.ok) console.error(`[startup] OpenAI refuses the key, every customer will get "assistant offline": ${ai.error}`);
});
