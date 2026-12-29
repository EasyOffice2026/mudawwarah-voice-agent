import { app } from './app.js';
import { config, isWhatsappConfigured, isOpenAiConfigured } from './config.js';
import * as orders from './orders.js';
import { startReconciling, recover } from './flow.js';
import { checkKey } from './openai.js';
import * as support from './support.js';
import * as dailyReport from './dailyReport.js';
import * as teamSettings from './teamSettings.js';

app.listen(config.port, async () => {
  console.log(`Mudawwarah voice agent listening on :${config.port} (tenant ${config.mdawra.tenant}, payment ${config.payment.provider})`);
  if (!isWhatsappConfigured()) console.warn('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — replies will not be delivered');
  if (!config.whatsapp.appSecret) console.error('WHATSAPP_APP_SECRET not set — every incoming webhook is refused (503) until it is: no message will be answered');
  if (config.menuPage.enabled && !config.menuPage.secret && !config.whatsapp.appSecret) console.warn('MENU_PAGE is on but neither MENU_LINK_SECRET nor WHATSAPP_APP_SECRET is set — the menu page is off');
  if (!config.dataDir) console.warn('DATA_DIR not set — conversations, tracked orders, unanswered messages and orders on their way to the website are kept in memory only and lost on a restart');
  if (!config.whatsapp.verifyToken) console.warn('WHATSAPP_VERIFY_TOKEN not set — Meta cannot verify the webhook address');
  if (!isOpenAiConfigured()) console.warn('OPENAI_API_KEY not set — voice notes cannot be transcribed');
  // The team's number and hours: Render's, else the website's (Admin -> Settings -> WhatsApp team alerts), read now
  // and every few minutes. The last answer is kept in DATA_DIR, so alerts work while the website is still waking up.
  teamSettings
    .refresh()
    .then(() => {
      const from = teamSettings.sources();
      console.log(`[startup] team number from ${from.number || 'nowhere'}, team hours from ${from.hours || 'nowhere'}`);
      if (!orders.teamIsAlerted()) console.warn('No team number (KITCHEN_WHATSAPP_NUMBER, or Admin -> Settings -> WhatsApp team alerts on the website) — complaints, "talk to our team" and "order not received" alert nobody; customers are given the restaurant phone from the website settings instead');
    })
    .catch(() => {})
    .finally(() => teamSettings.start());
  orders.startPolling();
  startReconciling();
  // The owner's daily report on WhatsApp (DAILY_REPORT_TO); said at start whether it can work.
  const report = config.dailyReport;
  if (report.to.length) {
    const { h, m } = dailyReport.timeOfDay();
    console.log(`[startup] daily report at ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} Kuwait time, in ${report.lang === 'ar' ? 'Arabic' : 'English'}, to ${report.to.length} number(s)`);
    if (!config.support.key) console.error('[startup] DAILY_REPORT_TO is set but SUPPORT_INBOX_KEY is not: the website gives no daily report without it, none is sent');
    if (!report.template) console.warn('[startup] DAILY_REPORT_TEMPLATE not set: a number that has not written to the bot in the last 24 hours will not get the daily report');
    dailyReport.start();
  }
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
