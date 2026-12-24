// Provider failure copy ends with "Check it in Settings, Providers." (R5, D-213). Wherever that
// copy is shown, the phrase becomes a link to the workspace's Providers settings tab, so the
// person can fix a refused key in one click. Other text is rendered unchanged.

import { PROVIDER_SETTINGS_PHRASE } from '@weir/schemas';
import Link from 'next/link';

/** `base` is `/{org}/{ws}`. */
export function ProviderSettingsText({ text, base }: { text: string; base: string }) {
  const at = text.indexOf(PROVIDER_SETTINGS_PHRASE);
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <Link
        href={`${base}/settings/providers`}
        className="font-medium underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {PROVIDER_SETTINGS_PHRASE}
      </Link>
      {text.slice(at + PROVIDER_SETTINGS_PHRASE.length)}
    </>
  );
}
