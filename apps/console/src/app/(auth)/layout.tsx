// Shared layout for the signed-out pages, matching the website sign-in
// (.mockups/weir-brand/Sign-in.dc.html, D-AUTH): the form side on the left with the wordmark, a
// "Back to weir" link and a legal footer; the Carbon visual side on the right, hidden at 1080 px
// and below. The root layout applies the system light or dark preference; the Weir palette for
// these pages lives in auth.css under `.weir-auth`.

import type { ReactNode } from 'react';
import { AuthArt } from './_components/auth-art';
import { WeirWordmark } from './_components/weir-wordmark';
import './auth.css';

const WEBSITE_URL = 'https://weir.morganwest.me';
const LEGAL = [
  { label: 'Privacy', href: 'https://weir.morganwest.me/privacy' },
  { label: 'Terms', href: 'https://weir.morganwest.me/terms' },
] as const;

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="weir-auth grid min-h-dvh grid-cols-1 min-[1081px]:grid-cols-2">
      <div className="flex min-w-0 flex-col px-6 py-8 sm:px-[clamp(24px,5vw,64px)]">
        <header className="flex items-center justify-between gap-4">
          {/* Named by its content (the wordmark's own "Weir" plus "home"), not aria-label, whose
              text would not match the drawn letters (axe label-content-name-mismatch). */}
          <a href={WEBSITE_URL} className="rounded-sm">
            <WeirWordmark />
            <span className="sr-only"> home</span>
          </a>
          <a href={WEBSITE_URL} className="wa-quiet rounded-sm text-sm">
            Back to weir
          </a>
        </header>
        <main className="flex flex-1 items-center justify-center py-14">
          <div className="w-full max-w-[400px]">{children}</div>
        </main>
        <footer className="flex flex-wrap justify-between gap-3 text-[12.5px] text-[var(--wa-muted)]">
          <span>© {new Date().getUTCFullYear()} Morgan West</span>
          <nav aria-label="Legal" className="flex gap-4">
            {LEGAL.map((link) => (
              <a key={link.label} href={link.href} className="wa-quiet rounded-sm font-normal">
                {link.label}
              </a>
            ))}
          </nav>
        </footer>
      </div>
      <aside
        aria-label="About Weir"
        className="relative hidden flex-col justify-center overflow-hidden bg-[#16181D] p-16 text-[#E8EAED] min-[1081px]:flex dark:border-[#2C3038] dark:border-l dark:bg-[#1C1F25]"
      >
        <AuthArt />
      </aside>
    </div>
  );
}
