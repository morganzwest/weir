'use client';

// Profile and security (T7.2, D-36, D-37, D-160). Cards: Profile (name, email), Two-factor
// authentication (authenticator app on or off; set up, regenerate recovery codes, turn off with
// the password), Passkeys (list, add with an optional name, remove with a confirmation).

import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { AUTH_COPY, twoFactorPasswordSchema } from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
} from '@weir/ui';
import {
  ArrowLeft,
  Check,
  Fingerprint,
  KeyRound,
  Loader2,
  Minus,
  Plus,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import {
  passkeyRegistrationOptionsAction,
  removePasskeyAction,
  verifyPasskeyRegistrationAction,
} from '../../actions/passkeys';
import { regenerateRecoveryCodesAction, turnOffTwoFactorAction } from '../../actions/two-factor';
import { RecoveryCodes } from '../../components/auth/recovery-codes';

export interface PasskeyRow {
  id: string;
  name: string;
  createdAt: string;
  /** Synced across the person's devices (backed up), as the authenticator reports. */
  synced: boolean;
}

const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });

function OnOff({ on }: { on: boolean }) {
  return on ? (
    <Badge variant="success">
      <Check aria-hidden="true" />
      On
    </Badge>
  ) : (
    <Badge variant="secondary">
      <Minus aria-hidden="true" />
      Off
    </Badge>
  );
}

export function AccountSecurity({
  name,
  email,
  totpEnabled,
  passkeys,
  requiredBy,
  home,
  profileHref = null,
}: {
  name: string;
  email: string;
  totpEnabled: boolean;
  passkeys: PasskeyRow[];
  requiredBy: string[];
  home: string;
  /** D-281: Profile in the default workspace, for alerts and out of office; null without one. */
  profileHref?: string | null;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<
    | { kind: 'regenerate' }
    | { kind: 'turn-off' }
    | { kind: 'add-passkey' }
    | { kind: 'remove-passkey'; passkey: PasskeyRow }
    | null
  >(null);
  const close = () => setDialog(null);
  const done = (message: string, description?: string) => {
    close();
    toast.success(message, description ? { description } : undefined);
    router.refresh();
  };

  return (
    <div className="space-y-6">
      <div>
        <Link
          href={home}
          className="mb-4 inline-flex items-center gap-1.5 text-muted-foreground text-sm underline-offset-3 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to Weir
        </Link>
        <h1 className="font-semibold text-2xl tracking-tight">Profile and security</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Your sign-in details apply in every organisation you belong to.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Name</dt>
            <dd className="min-w-0 break-words">{name}</dd>
            <dt className="text-muted-foreground">Email</dt>
            <dd className="min-w-0 break-all">{email}</dd>
          </dl>
          {profileHref ? (
            <p className="mt-4 text-muted-foreground text-sm">
              Approval alerts and out-of-office cover are set in each organisation:{' '}
              <Link
                href={`${profileHref}/notifications`}
                className="rounded-sm text-foreground underline underline-offset-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Notifications
              </Link>{' '}
              and{' '}
              <Link
                href={`${profileHref}/out-of-office`}
                className="rounded-sm text-foreground underline underline-offset-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Out of office
              </Link>
              .
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Two-factor authentication</CardTitle>
          <CardDescription>
            A code from an authenticator app after your password. Recovery codes sign you in if you
            lose your phone.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
              <span className="font-medium text-sm">Authenticator app</span>
              <OnOff on={totpEnabled} />
            </div>
            <div className="flex flex-wrap gap-2">
              {totpEnabled ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setDialog({ kind: 'regenerate' })}
                  >
                    Regenerate recovery codes
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setDialog({ kind: 'turn-off' })}
                  >
                    Turn off
                  </Button>
                </>
              ) : (
                <Button asChild size="sm">
                  <Link href="/two-factor/setup?next=/account">Set up</Link>
                </Button>
              )}
            </div>
          </div>
          {requiredBy.length > 0 ? (
            <p className="text-muted-foreground text-xs">Required by {requiredBy.join(', ')}.</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Passkeys</CardTitle>
          <CardDescription>
            Sign in with your fingerprint, face or device PIN instead of a password and code.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {passkeys.length === 0 ? (
            <p className="text-muted-foreground text-sm">No passkeys yet.</p>
          ) : (
            <ul aria-label="Passkeys" className="divide-y rounded-lg border">
              {passkeys.map((passkey) => (
                <li
                  key={passkey.id}
                  className="flex items-center justify-between gap-3 px-3 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Fingerprint
                      className="size-4 flex-none text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-sm">{passkey.name}</p>
                      <p className="text-muted-foreground text-xs">
                        Added {dateFormat.format(new Date(passkey.createdAt))}
                        {passkey.synced ? ' · Synced' : ''}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${passkey.name}`}
                    onClick={() => setDialog({ kind: 'remove-passkey', passkey })}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Button variant="outline" size="sm" onClick={() => setDialog({ kind: 'add-passkey' })}>
            <Plus aria-hidden="true" />
            Add a passkey
          </Button>
        </CardContent>
      </Card>

      <Dialog open={dialog !== null} onOpenChange={(open) => (open ? null : close())}>
        <DialogContent className="sm:max-w-[440px]">
          {dialog?.kind === 'regenerate' ? (
            <RegenerateDialog onDone={() => done('Recovery codes regenerated')} />
          ) : null}
          {dialog?.kind === 'turn-off' ? (
            <TurnOffDialog onCancel={close} onDone={() => done('Two-factor turned off')} />
          ) : null}
          {dialog?.kind === 'add-passkey' ? (
            <AddPasskeyDialog onCancel={close} onDone={() => done('Passkey added')} />
          ) : null}
          {dialog?.kind === 'remove-passkey' ? (
            <RemovePasskeyDialog
              passkey={dialog.passkey}
              onCancel={close}
              onDone={() => done('Passkey removed', dialog.passkey.name)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function PasswordInput({ error, autoFocus }: { error?: string | undefined; autoFocus?: boolean }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Password</Label>
      <Input
        id={id}
        name="password"
        type="password"
        autoComplete="current-password"
        autoFocus={autoFocus}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error ? (
        <p id={`${id}-error`} className="text-danger text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function FormAlert({ message }: { message?: string | undefined }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-danger text-sm">
      {message}
    </p>
  );
}

function BusyLabel({
  busy,
  label,
  busyLabel,
}: {
  busy: boolean;
  label: string;
  busyLabel: string;
}) {
  return busy ? (
    <>
      <Loader2 className="animate-spin" aria-hidden="true" />
      {busyLabel}
    </>
  ) : (
    label
  );
}

/** Reads and checks the password field; null with the error shown when it is empty. */
function readPassword(form: HTMLFormElement, setError: (message: string) => void) {
  const parsed = twoFactorPasswordSchema.safeParse({
    password: (new FormData(form).get('password') as string | null) ?? '',
  });
  if (!parsed.success) {
    setError(parsed.error.issues[0]?.message ?? AUTH_COPY.passwordRequired);
    return null;
  }
  return parsed.data;
}

function RegenerateDialog({ onDone }: { onDone: () => void }) {
  const [codes, setCodes] = useState<string[]>();
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = readPassword(event.currentTarget, setError);
    if (!data) return;
    setBusy(true);
    setError(undefined);
    setFormError(undefined);
    try {
      const result = await regenerateRecoveryCodesAction(data);
      if (result.ok) setCodes(result.recoveryCodes);
      else {
        setError(result.fieldErrors?.password);
        setFormError(result.formError);
      }
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  if (codes) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Save your recovery codes</DialogTitle>
          <DialogDescription>
            Your old codes no longer work. Each new code signs you in once.
          </DialogDescription>
        </DialogHeader>
        <div>
          <RecoveryCodes codes={codes} onContinue={onDone} continueLabel="Done" />
        </div>
      </>
    );
  }
  return (
    <form noValidate onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>Regenerate recovery codes</DialogTitle>
        <DialogDescription>
          Confirm your password. Your current recovery codes stop working straight away.
        </DialogDescription>
      </DialogHeader>
      <FormAlert message={formError} />
      <PasswordInput error={error} autoFocus />
      <DialogFooter>
        <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
          <BusyLabel busy={busy} label="Regenerate" busyLabel="Checking…" />
        </Button>
      </DialogFooter>
    </form>
  );
}

function TurnOffDialog({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = readPassword(event.currentTarget, setError);
    if (!data) return;
    setBusy(true);
    setError(undefined);
    setFormError(undefined);
    try {
      const result = await turnOffTwoFactorAction(data);
      if (result.ok) onDone();
      else {
        setError(result.fieldErrors?.password);
        setFormError(result.formError);
      }
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>Turn off two-factor?</DialogTitle>
        <DialogDescription>
          Signing in with your password will no longer ask for a code, and your recovery codes stop
          working.
        </DialogDescription>
      </DialogHeader>
      <FormAlert message={formError} />
      <PasswordInput error={error} autoFocus />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={busy} aria-busy={busy || undefined}>
          <BusyLabel busy={busy} label="Turn off" busyLabel="Turning off…" />
        </Button>
      </DialogFooter>
    </form>
  );
}

function AddPasskeyDialog({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = ((new FormData(event.currentTarget).get('name') as string | null) ?? '').trim();
    if (name.length > 60) {
      setError(AUTH_COPY.passkeyNameInvalid);
      return;
    }
    if (!browserSupportsWebAuthn()) {
      setFormError(AUTH_COPY.passkeyUnsupported);
      return;
    }
    setBusy(true);
    setError(undefined);
    setFormError(undefined);
    try {
      const options = await passkeyRegistrationOptionsAction();
      if (!options.ok) {
        setFormError(options.formError);
        return;
      }
      let response: unknown;
      try {
        response = await startRegistration({
          // biome-ignore lint/suspicious/noExplicitAny: the server's options are the library's JSON shape.
          optionsJSON: options.options as any,
        });
      } catch (caught) {
        const errorName = (caught as { name?: unknown } | null)?.name;
        setFormError(
          errorName === 'InvalidStateError'
            ? AUTH_COPY.passkeyAlreadyRegistered
            : errorName === 'NotAllowedError' || errorName === 'AbortError'
              ? AUTH_COPY.passkeyCancelled
              : AUTH_COPY.passkeyFailed,
        );
        return;
      }
      const result = await verifyPasskeyRegistrationAction({ response, name });
      if (result.ok) onDone();
      else {
        setError(result.fieldErrors?.name);
        setFormError(result.formError || undefined);
      }
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>Add a passkey</DialogTitle>
        <DialogDescription>
          Your browser asks you to confirm with your fingerprint, face, device PIN or security key.
        </DialogDescription>
      </DialogHeader>
      <FormAlert message={formError} />
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-name`}>Name (optional)</Label>
        <Input
          id={`${id}-name`}
          name="name"
          placeholder="e.g. Work laptop"
          maxLength={80}
          autoFocus
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-name-error` : undefined}
        />
        {error ? (
          <p id={`${id}-name-error`} className="text-danger text-xs">
            {error}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
          <BusyLabel busy={busy} label="Continue" busyLabel="Waiting for your device…" />
        </Button>
      </DialogFooter>
    </form>
  );
}

function RemovePasskeyDialog({
  passkey,
  onCancel,
  onDone,
}: {
  passkey: PasskeyRow;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function remove() {
    setBusy(true);
    setFormError(undefined);
    try {
      const result = await removePasskeyAction({ id: passkey.id });
      if (result.ok) onDone();
      else setFormError(result.formError);
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>Remove {passkey.name}?</DialogTitle>
        <DialogDescription>
          You can no longer sign in with this passkey. Remove it from your device too.
        </DialogDescription>
      </DialogHeader>
      <FormAlert message={formError} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void remove()}
        >
          <BusyLabel busy={busy} label="Remove" busyLabel="Removing…" />
        </Button>
      </DialogFooter>
    </div>
  );
}
