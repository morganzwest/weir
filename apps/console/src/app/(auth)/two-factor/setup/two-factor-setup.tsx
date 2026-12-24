'use client';

// Authenticator setup (D-36, D-137). Step 0 confirms the password (Better Auth issues a secret
// only then). Step 1 "Set up two-factor authentication": QR code, the manual key in groups of
// four (four groups a line, with "Copy setup key"), "Enter the 6-digit code from your app",
// "Verify". Step 2 "Save your recovery codes": ten single-use codes, Download (.txt) and Copy, and
// "I’ve saved these codes" before "Continue". When an organisation requires two-factor, every
// step before the codes offers "Sign out" (the only other way out is the browser).

import { AUTH_COPY, twoFactorPasswordSchema, twoFactorVerifySchema } from '@weir/schemas';
import { Button, toast } from '@weir/ui';
import { Copy } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import {
  confirmTwoFactorSetupAction,
  startTwoFactorSetupAction,
} from '../../../../actions/two-factor';
import { RecoveryCodes } from '../../../../components/auth/recovery-codes';
import {
  AUTH_QUIET_LINK,
  AuthHeading,
  FormError,
  formValues,
  isNextRedirect,
  PasswordField,
  SubmitButton,
  useAuthForm,
} from '../../_components/fields';
import { OtpInput } from '../../_components/otp-input';

interface Issued {
  qr: boolean[][];
  setupKey: string;
  recoveryCodes: string[];
}

/** The QR modules as one SVG path (dark modules only), scaled to the box. */
function QrCode({ modules }: { modules: boolean[][] }) {
  const size = modules.length;
  let path = '';
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    });
  });
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-44 rounded-xl border border-[#CDD1D8] bg-white p-2"
    >
      <path d={path} fill="#16181D" />
    </svg>
  );
}

/** "Sign out", for people an organisation sent here (they cannot skip set-up). */
function SignOutLink() {
  return (
    <p className="mt-[22px]">
      <Link href="/sign-out" className={AUTH_QUIET_LINK}>
        Sign out
      </Link>
    </p>
  );
}

/** The manual key in balanced lines of four groups, with a copy button. */
function SetupKey({ value }: { value: string }) {
  const groups = value.split(/\s+/).filter(Boolean);
  async function copy() {
    try {
      await navigator.clipboard.writeText(groups.join(''));
      toast.success('Key copied');
    } catch {
      toast.error('Could not copy the key. Select it and copy it instead.');
    }
  }
  return (
    <div className="mb-[22px] flex items-center gap-2">
      <p
        className="wa-mono grid grid-cols-4 gap-x-2 gap-y-0.5 text-sm tracking-wide"
        data-testid="two-factor-setup-key"
      >
        {groups.map((group, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: groups of a fixed key, may repeat.
          <span key={index}>{group} </span>
        ))}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        aria-label="Copy setup key"
        onClick={() => void copy()}
      >
        <Copy aria-hidden="true" />
      </Button>
    </div>
  );
}

export function TwoFactorSetup({
  home,
  requiredBy = [],
}: {
  home: string;
  /** Organisations whose "Require two-factor" sent the person here (FR-10, D-36). */
  requiredBy?: string[];
}) {
  const router = useRouter();
  const [issued, setIssued] = useState<Issued>();
  const [step, setStep] = useState<'password' | 'scan' | 'codes'>('password');
  const passwordForm = useAuthForm(twoFactorPasswordSchema);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Bumped after a wrong code: focus returns to the first box once the boxes are enabled again.
  const [refocus, setRefocus] = useState(0);
  const id = useId();

  async function onPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = passwordForm.validate(formValues(event.currentTarget));
    if (!data) return;
    passwordForm.setFormError(undefined);
    passwordForm.setBusy(true);
    try {
      const result = await startTwoFactorSetupAction(data);
      if (result.ok) {
        setIssued(result);
        setStep('scan');
      } else if (result.restart) {
        router.push('/sign-in?next=/two-factor/setup');
      } else {
        passwordForm.showServerErrors(result);
      }
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      passwordForm.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      passwordForm.setBusy(false);
    }
  }

  async function verify(value: string) {
    if (busy) return;
    const parsed = twoFactorVerifySchema.safeParse({ code: value });
    if (!parsed.success) {
      setCodeError(parsed.error.issues[0]?.message ?? AUTH_COPY.otpIncomplete);
      return;
    }
    setBusy(true);
    setFormError(undefined);
    try {
      const result = await confirmTwoFactorSetupAction(parsed.data);
      if (result.ok) {
        setStep('codes');
      } else {
        setCodeError(result.fieldErrors?.code);
        setFormError(result.formError);
        if (result.fieldErrors?.code) {
          setCode('');
          setRefocus((n) => n + 1);
        }
      }
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  function finish() {
    router.push(home);
    router.refresh();
  }

  const required = requiredBy.length > 0;
  const requiredNote = required
    ? `${listNames(requiredBy)} ${requiredBy.length === 1 ? 'requires' : 'require'} two-factor authentication. `
    : '';

  if (step === 'password' || !issued) {
    return (
      <div className="wa-step w-full">
        <AuthHeading
          title="Set up two-factor authentication"
          subtitle={`${requiredNote}Confirm your password to set up an authenticator app.`}
        />
        <FormError ref={passwordForm.errorRef} message={passwordForm.formError} />
        <form
          ref={passwordForm.formRef}
          noValidate
          onChange={passwordForm.clearFieldError}
          onSubmit={onPassword}
        >
          <PasswordField
            label="Password"
            name="password"
            autoComplete="current-password"
            autoFocus
            error={passwordForm.errors.password}
          />
          <SubmitButton busy={passwordForm.busy} busyLabel="Checking…">
            Continue
          </SubmitButton>
        </form>
        {required ? <SignOutLink /> : null}
      </div>
    );
  }

  if (step === 'scan') {
    const codeErrorId = `${id}-code-error`;
    return (
      <div className="wa-step w-full">
        <AuthHeading
          title="Set up two-factor authentication"
          subtitle="Scan the QR code with an authenticator app such as 1Password, Google Authenticator or Microsoft Authenticator."
        />
        <div className="mb-4">
          <QrCode modules={issued.qr} />
        </div>
        <p className="mb-1 text-[13px] text-muted-foreground">
          Can’t scan it? Enter this key instead.
        </p>
        <SetupKey value={issued.setupKey} />
        <FormError message={formError} />
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void verify(code);
          }}
        >
          <p className="mb-2 font-semibold text-sm">Enter the 6-digit code from your app</p>
          <div className="mb-[22px] space-y-2">
            <OtpInput
              value={code}
              onChange={(value) => {
                setCode(value);
                setCodeError(undefined);
              }}
              onComplete={(value) => void verify(value)}
              invalid={Boolean(codeError)}
              describedBy={codeError ? codeErrorId : undefined}
              autoFocus
              disabled={busy}
              focusKey={refocus}
            />
            {codeError ? (
              <p id={codeErrorId} role="alert" className="text-[13px] text-danger">
                {codeError}
              </p>
            ) : null}
          </div>
          <SubmitButton busy={busy} busyLabel="Verifying…">
            Verify
          </SubmitButton>
        </form>
        {required ? <SignOutLink /> : null}
      </div>
    );
  }

  return (
    <div className="wa-step w-full">
      <AuthHeading
        title="Save your recovery codes"
        subtitle="Each code signs you in once if you lose your authenticator. Keep them somewhere safe."
      />
      <RecoveryCodes codes={issued.recoveryCodes} onContinue={finish} />
    </div>
  );
}

/** "Acme", "Acme and Beta", "Acme, Beta and Cove". */
function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
