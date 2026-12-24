// The TypeScript SDK's install line and client example, shown on Developers > SDK (T5.6, D-186,
// D-202). The example uses the workspace's API origin and the prototype's sample event, and is
// written as the SDK README writes it, so it compiles in a strict project
// (`noUncheckedIndexedAccess` included).

export const SDK_INSTALL = 'npm install @weirlabs/sdk';

export function sdkExample(apiBaseUrl: string): string {
  return [
    'import { WeirClient } from "@weirlabs/sdk";',
    '',
    'const weir = new WeirClient({',
    '  apiKey: process.env.WEIR_API_KEY!,',
    `  baseUrl: ${JSON.stringify(apiBaseUrl)},`,
    '});',
    '',
    'const { runs } = await weir.events.publish(',
    '  { name: "guest.checkin.early_request", data: { reservationId: "AA-24811" } },',
    '  { idempotencyKey: "AA-24811:early" },',
    ');',
    'const run = await weir.runs.get(runs[0]!.id);',
    '',
  ].join('\n');
}
