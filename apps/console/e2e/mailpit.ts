// Reads emails the console sent from the Mailpit REST API (docker-compose.dev.yml, D-67).

import { expect } from '@playwright/test';

const MAILPIT = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';

interface Summary {
  ID: string;
  Subject: string;
}

/** Waits for the newest email to `to` whose subject contains `subject` and returns its first link. */
export async function linkFromEmail(to: string, subject: string): Promise<URL> {
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        const query = encodeURIComponent(`to:"${to}" subject:"${subject}"`);
        const response = await fetch(`${MAILPIT}/api/v1/search?query=${query}&limit=1`);
        const body = (await response.json()) as { messages: Summary[] };
        id = body.messages[0]?.ID;
        return id;
      },
      { timeout: 20_000, message: `email "${subject}" to ${to}` },
    )
    .toBeTruthy();
  const message = (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as {
    Text: string;
  };
  const match = message.Text.match(/https?:\/\/\S+/);
  if (!match) throw new Error(`No link in "${subject}".`);
  return new URL(match[0]);
}

export async function countEmails(to: string): Promise<number> {
  const query = encodeURIComponent(`to:"${to}"`);
  const response = await fetch(`${MAILPIT}/api/v1/search?query=${query}`);
  return ((await response.json()) as { messages_count: number }).messages_count;
}
