import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
export function home(env: NodeJS.ProcessEnv = process.env): string {
  return env.TABOR_HOME ?? (env.TABOR_DB ? dirname(resolve(env.TABOR_DB)) : join(env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'tabor'));
}
export function dbPath(env: NodeJS.ProcessEnv = process.env): string { return env.TABOR_DB ?? join(home(env), 'shelf.db'); }
