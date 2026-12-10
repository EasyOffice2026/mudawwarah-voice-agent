// Puts the restaurant's own phone number on WhatsApp, one step at a time.
// Meta confirms the number with a six-digit code; for a landline that code comes
// as a phone call, so somebody has to answer the line and write the digits down.
//
//   npm run number -- status                         numbers on the account and where each one stands
//   npm run number -- add 96522008080 "Modawrah"     add the number with the name customers will see (no call yet)
//   npm run number -- call 96522008080 --ready       RINGS THE PHONE NOW and reads the code (add --arabic for Arabic)
//   npm run number -- verify 96522008080 123456      enter the code that was read out
//   npm run number -- register 96522008080 482913    switch the number on; the six digits are a PIN you choose and keep
//
// "call" does nothing without --ready, so the people at the phone can be told first.
// Needs WHATSAPP_TOKEN and WHATSAPP_BUSINESS_ACCOUNT_ID. Nothing here changes the
// number the bot answers on: that is WHATSAPP_PHONE_NUMBER_ID, set by hand at the end.
import { config } from '../src/config.js';

const { token, wabaId, apiVersion, phoneNumberId } = config.whatsapp;
const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((arg) => arg.startsWith('--')));
const args = rest.filter((arg) => !arg.startsWith('--'));
const digits = (value) => String(value || '').replace(/\D/g, '');

const graph = async (path, body) => {
  const response = await fetch(`https://graph.facebook.com/${apiVersion}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = data?.error || {};
    const detail = [error.error_user_title, error.error_user_msg, error.error_data?.details].filter(Boolean).join(' - ');
    throw new Error(`${error.message || `Meta answered ${response.status}`}${detail ? ` (${detail})` : ''}`);
  }
  return data;
};

const numbers = async () =>
  (await graph(`${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,code_verification_status,name_status,status,platform_type&limit=100`)).data || [];

const find = async (number) => {
  const wanted = digits(number);
  if (!wanted) throw new Error('Give the phone number with its country code, for example 96522008080.');
  const match = (await numbers()).find((entry) => digits(entry.display_phone_number) === wanted);
  if (!match) throw new Error(`${wanted} is not on the WhatsApp account yet. Add it first: npm run number -- add ${wanted} "Name customers see"`);
  return match;
};

const describe = (entry) => {
  const confirmed = entry.code_verification_status === 'VERIFIED';
  const on = entry.status === 'CONNECTED';
  const step = on ? 'switched on' : confirmed ? 'code confirmed, not switched on yet (next: register)' : 'waiting for the code (next: call)';
  const inUse = entry.id === phoneNumberId ? '   <- the bot answers on this one' : '';
  return `${entry.display_phone_number}  "${entry.verified_name}"  ${step}  [id ${entry.id}, name ${entry.name_status}]${inUse}`;
};

const steps = {
  async status() {
    const list = await numbers();
    console.log(list.length ? list.map(describe).join('\n') : 'No numbers on this WhatsApp account.');
  },

  async add() {
    const [number, name] = args;
    const wanted = digits(number);
    // Kuwait only, like the rest of the bot: country code 965 and eight digits.
    if (!/^965\d{8}$/.test(wanted)) throw new Error('Give the Kuwait number with its country code, for example 96522008080.');
    if (!name?.trim()) throw new Error('Give the name customers will see, in quotes, for example "Modawrah".');
    const existing = (await numbers()).find((entry) => digits(entry.display_phone_number) === wanted);
    if (existing) return console.log(`Already on the account:\n${describe(existing)}`);
    const added = await graph(`${wabaId}/phone_numbers`, { cc: '965', phone_number: wanted.slice(3), verified_name: name.trim() });
    console.log(`Added +${wanted} as "${name.trim()}" (id ${added.id}). No call has been made.`);
    console.log(`When the people at the phone are ready: npm run number -- call ${wanted} --ready`);
  },

  async call() {
    const entry = await find(args[0]);
    if (entry.status === 'CONNECTED') return console.log(`${entry.display_phone_number} is already switched on.`);
    if (entry.code_verification_status === 'VERIFIED') return console.log(`${entry.display_phone_number} is already confirmed. Next: register.`);
    if (!flags.has('--ready')) {
      console.log(`This rings ${entry.display_phone_number} straight away and a recorded voice reads six digits.`);
      console.log('Tell the people at the phone first, then run the same command with --ready.');
      return;
    }
    const method = flags.has('--sms') ? 'SMS' : 'VOICE';
    await graph(`${entry.id}/request_code`, { code_method: method, language: flags.has('--arabic') ? 'ar' : 'en_US' });
    console.log(method === 'VOICE' ? `Calling ${entry.display_phone_number} now. Write down the six digits.` : `Text message sent to ${entry.display_phone_number}.`);
    console.log(`Then: npm run number -- verify ${digits(entry.display_phone_number)} <the six digits>`);
  },

  async verify() {
    const entry = await find(args[0]);
    const code = digits(args[1]);
    if (code.length !== 6) throw new Error('Give the six digits that were read out.');
    await graph(`${entry.id}/verify_code`, { code });
    console.log(`${entry.display_phone_number} is confirmed.`);
    console.log(`Next: npm run number -- register ${digits(entry.display_phone_number)} <a six-digit PIN you choose and keep safe>`);
  },

  async register() {
    const entry = await find(args[0]);
    const pin = digits(args[1]);
    if (pin.length !== 6) throw new Error('Choose a six-digit PIN. Meta asks for it if the number is ever moved, so keep it safe.');
    await graph(`${entry.id}/register`, { messaging_product: 'whatsapp', pin });
    console.log(`${entry.display_phone_number} is switched on.`);
    console.log(`To make the bot answer on it, set WHATSAPP_PHONE_NUMBER_ID=${entry.id} where the bot runs (Render: Environment), then redeploy.`);
  },
};

try {
  if (!token || !wabaId) throw new Error('Set WHATSAPP_TOKEN and WHATSAPP_BUSINESS_ACCOUNT_ID first.');
  if (!steps[command]) throw new Error('Use one of: status, add, call, verify, register. The top of scripts/whatsapp-number.mjs shows each.');
  await steps[command]();
} catch (error) {
  console.error(`Stopped: ${error.message}`);
  process.exitCode = 1;
}
