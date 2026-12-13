import fs from 'fs';
import path from 'path';
import { config } from './config.js';

/**
 * The files that must outlive a restart (DATA_DIR): conversations, tracked orders, checkout attempts, the inbound
 * message log and the notices still to deliver. Without DATA_DIR everything is kept in memory only, and a restart
 * loses it: that is how the service runs on a host without a disk (README, "What survives a restart").
 */

let lastError = null;

/** Where a file lives, or null when nothing is kept on disk. Read each time, so tests can point it elsewhere. */
export const fileFor = (name) => (config.dataDir ? path.join(config.dataDir, name) : null);

export const readJson = (name, fallback) => {
  const file = fileFor(name);
  if (!file || !fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error('[storage] could not read', file, error.message);
    return fallback;
  }
};

/** Written in one piece and renamed, so a crash mid-write cannot leave half a file. False when it could not be written. */
export const writeJson = (name, value) => {
  const file = fileFor(name);
  if (!file) return true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
    fs.renameSync(`${file}.tmp`, file);
    lastError = null;
    return true;
  } catch (error) {
    lastError = error.message;
    console.error('[storage] could not write', file, error.message);
    return false;
  }
};

/** Adds one line to a log file and waits until it is on the disk. Throws when it cannot: the caller must not go on as if it were kept. */
export const appendLine = (name, line) => {
  const file = fileFor(name);
  if (!file) return;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, 'a');
    fs.writeSync(fd, `${line}\n`);
    fs.fsyncSync(fd);
    lastError = null;
  } catch (error) {
    lastError = error.message;
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

export const readLines = (name) => {
  const file = fileFor(name);
  if (!file || !fs.existsSync(file)) return [];
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch (error) {
    console.error('[storage] could not read', file, error.message);
    return [];
  }
};

/** Replaces a log file with these lines (used to drop what is no longer needed from it). */
export const rewriteLines = (name, lines) => {
  const file = fileFor(name);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, lines.length ? `${lines.join('\n')}\n` : '');
    fs.renameSync(`${file}.tmp`, file);
    lastError = null;
  } catch (error) {
    lastError = error.message;
    console.error('[storage] could not write', file, error.message);
  }
};

/**
 * For the readiness check: `durable` is whether anything is kept on disk at all, `writable` whether the folder
 * can be written right now (tried with a small file), `error` the last write that failed.
 */
export const status = () => {
  if (!config.dataDir) return { durable: false, writable: null, error: null };
  const probe = path.join(config.dataDir, `.probe-${process.pid}`);
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return { durable: true, writable: true, error: lastError };
  } catch (error) {
    return { durable: true, writable: false, error: error.message };
  }
};
