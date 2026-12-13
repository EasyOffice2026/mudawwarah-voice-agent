import crypto from 'crypto';
import { fileFor, appendLine, readLines, rewriteLines } from './storage.js';

/**
 * Every inbound message, written down before WhatsApp is told "received".
 *
 * Meta sends a webhook again when it gets no 200, and sometimes sends one twice anyway. Each message id is
 * accepted once: the ids are kept here (in DATA_DIR/inbox.log, when there is a DATA_DIR), so a second copy is
 * recognised after a restart too. A message is PENDING until its turn comes, STARTED while it is being handled,
 * and leaves the log when it is done. After a restart, what was PENDING is handled as if it had just arrived and
 * what was STARTED is looked at one by one (see `recover` in flow.js).
 *
 * The log is append-only: {"t":"in",…} when a message arrives, {"t":"start"} and {"t":"done"} as it moves on.
 * It is rewritten without the finished messages when it is read at start and every few thousand lines.
 */

const NAME = 'inbox.log';
// Meta retries a webhook for days; an id is remembered that long, within a bound.
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_SEEN = 20000;
const COMPACT_AFTER_LINES = 4000;

const seen = new Map();
const open = new Map();
let lines = 0;
let leftover = { pending: [], interrupted: [] };

const prune = (now = Date.now()) => {
  for (const [id, at] of seen) {
    if (open.has(id)) continue;
    if (now - at > KEEP_MS || seen.size > MAX_SEEN) seen.delete(id);
    else break;
  }
};

const compact = () => {
  prune();
  const kept = [...seen].filter(([id]) => !open.has(id)).map(([id, at]) => JSON.stringify({ t: 'seen', id, at }));
  const waiting = [...open.values()].flatMap((e) => [JSON.stringify({ t: 'in', id: e.id, phone: e.phone, at: e.at, input: e.input }), ...(e.state === 'STARTED' ? [JSON.stringify({ t: 'start', id: e.id })] : [])]);
  rewriteLines(NAME, [...kept, ...waiting]);
  lines = kept.length + waiting.length;
};

const note = (entry) => {
  if (!fileFor(NAME)) return;
  appendLine(NAME, JSON.stringify(entry));
  lines += 1;
};
/** For the steps after arrival: a line that cannot be written is logged, and the message is handled all the same. */
const noteQuietly = (entry) => {
  try {
    note(entry);
    if (lines > COMPACT_AFTER_LINES) compact();
  } catch (error) {
    console.error('[inbox] could not write to the message log', error.message);
  }
};

/**
 * Takes in one message. Returns the event to handle, or null for a message already taken in (a second delivery).
 * Throws when it cannot be written down: the webhook then answers with an error and Meta sends it again.
 */
export const accept = ({ id, phone, input, at = Date.now() }) => {
  const key = id || `local-${crypto.randomUUID()}`;
  if (seen.has(key)) return null;
  const event = { id: key, phone, input, at, state: 'PENDING' };
  note({ t: 'in', id: key, phone, at, input });
  seen.set(key, at);
  open.set(key, event);
  if (seen.size > MAX_SEEN) prune();
  return event;
};

export const start = (id) => {
  const event = open.get(id);
  if (!event || event.state === 'STARTED') return;
  event.state = 'STARTED';
  noteQuietly({ t: 'start', id });
};

export const done = (id) => {
  if (!open.delete(id)) return;
  noteQuietly({ t: 'done', id });
};

/** Lets an id be taken in again: the message could not be handled and its sender will send it once more. */
export const forget = (id) => {
  open.delete(id);
  if (!seen.delete(id)) return;
  noteQuietly({ t: 'forget', id });
};

/** Messages taken in but not finished, oldest first (for the readiness check and for tests). */
export const waiting = () => [...open.values()].sort((a, b) => a.at - b.at);

/**
 * Reads the log (at start, and in tests that stand in for a restart). What was not finished is kept for `recover`:
 * `pending` never started, `interrupted` was being handled when the service stopped.
 */
export const load = () => {
  seen.clear();
  open.clear();
  for (const line of readLines(NAME)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line cut short by a crash: the message it belonged to was never acknowledged, so Meta sends it again.
      continue;
    }
    if (entry.t === 'seen') seen.set(entry.id, entry.at);
    else if (entry.t === 'in') {
      seen.set(entry.id, entry.at);
      open.set(entry.id, { id: entry.id, phone: entry.phone, input: entry.input, at: entry.at, state: 'PENDING' });
    } else if (entry.t === 'start' && open.has(entry.id)) open.get(entry.id).state = 'STARTED';
    else if (entry.t === 'done') open.delete(entry.id);
    else if (entry.t === 'forget') {
      open.delete(entry.id);
      seen.delete(entry.id);
    }
  }
  leftover = { pending: waiting().filter((e) => e.state === 'PENDING'), interrupted: waiting().filter((e) => e.state === 'STARTED') };
  if (fileFor(NAME)) compact();
};

/** What the last `load` found unfinished; handed over once. */
export const takeLeftover = () => {
  const found = leftover;
  leftover = { pending: [], interrupted: [] };
  return found;
};

export const clearAll = () => {
  seen.clear();
  open.clear();
  lines = 0;
  leftover = { pending: [], interrupted: [] };
};

load();
