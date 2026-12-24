// The console's wiring for Profile > Notifications (D-282): the vault that seals browser
// subscriptions, created on first use so the console starts without a KEK and only turning on
// browser alerts fails.

import { secretsVaultFromEnv } from '@weir/core';

let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;

export function pushDeviceDeps() {
  vault ??= secretsVaultFromEnv(process.env);
  return { vault };
}
