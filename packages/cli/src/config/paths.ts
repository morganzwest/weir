// Where the CLI keeps its configuration: WEIR_CONFIG_DIR, else %APPDATA%\weir on Windows, else
// $XDG_CONFIG_HOME/weir, else ~/.config/weir. Never secrets: those go to the keychain or the
// encrypted file (credentials.enc) in the same folder.

import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../output';

export function configDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env.WEIR_CONFIG_DIR) return env.WEIR_CONFIG_DIR;
  if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'weir');
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'weir');
  return join(env.HOME ?? homedir(), '.config', 'weir');
}
