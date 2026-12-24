// `pnpm --filter @weir/core key:create -- --email <owner> --name <name>`: temporary admin
// script for the Phase 1 demo (D-86), removed when the Developers page (T7.6) lands. Needs
// DATABASE_URL (the repository root .env is loaded when present). Prints the secret once.

import { closeDatabase } from '@weir/db';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import {
  CreateKeyScriptError,
  parseCreateKeyArgs,
  runCreateKeyScript,
} from '../src/api-keys/admin-script';

const parsed = parseCreateKeyArgs(process.argv.slice(2));
if (!parsed.ok) {
  (parsed.help ? process.stdout : process.stderr).write(`${parsed.message}\n`);
  process.exit(parsed.help ? 0 : 1);
}

try {
  const { key, secret, orgSlug, workspaceName } = await runCreateKeyScript(parsed.args);
  const apiUrl = `http://localhost:${process.env.API_PORT ?? '3001'}`;
  process.stdout.write(
    [
      `API key created in ${orgSlug} / ${workspaceName}`,
      `  Name:    ${key.name}`,
      `  ID:      ${key.id}`,
      `  Prefix:  ${key.prefix}…`,
      `  Scopes:  ${key.scopes.join(', ')}`,
      `  Expires: ${key.expiresAt ?? 'never'}`,
      '',
      'Copy your key now. For security it will not be shown again.',
      secret,
      '',
      'Send an event:',
      `  curl ${apiUrl}/v1/events \\`,
      `    -H "Authorization: Bearer ${secret}" \\`,
      '    -H "Content-Type: application/json" \\',
      '    -H "Idempotency-Key: AA-24811:early" \\',
      `    -d '{"name":"guest.checkin.early_request","data":{"reservationId":"AA-24811","requestedTime":"12:30"}}'`,
      '',
    ].join('\n'),
  );
} catch (error) {
  if (error instanceof ValidationFailed) {
    const issues = error.issues.map((issue) => `  ${issue.path}: ${issue.message}`);
    process.stderr.write([error.detail, ...issues, ''].join('\n'));
  } else if (error instanceof CreateKeyScriptError || isWeirError(error)) {
    process.stderr.write(`${error.message}\n`);
  } else {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Creating the key failed: ${reason}\n`);
  }
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
