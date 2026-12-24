// Applies the theme before first paint (T1.3, FR-123, DECISIONS shell#2, D-206): the preference
// in localStorage (`weir.theme`: light or dark), else the system's light or dark setting, else
// Weir dark. The inline script in the root layout's <head> runs while the server's HTML is parsed,
// so there is no flash of the wrong theme; the server renders `dark` on <html> as well, so a
// browser without JavaScript gets Weir dark. When Next.js client-renders a document instead (a
// notFound() thrown in a layout), React never runs that script, so ThemeSync applies the class.

import { THEME_STORAGE_KEY } from '../../lib/shell-prefs';

const THEME_SCRIPT = `(function(){try{var d=document.documentElement,m=window.matchMedia('(prefers-color-scheme: light)');var a=function(){var p=null;try{p=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)})}catch(e){}d.classList.toggle('dark',p==='dark'||(p!=='light'&&!m.matches))};a();m.addEventListener('change',a)}catch(e){}})();`;

/** Theme bootstrap script, for the root layout's <head>. `nonce` is the request's CSP nonce (D-175). */
export function ThemeScript({ nonce }: { nonce?: string | undefined }) {
  return (
    <script
      id="weir-theme"
      nonce={nonce}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: static theme bootstrap, no user input
      dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }}
    />
  );
}
