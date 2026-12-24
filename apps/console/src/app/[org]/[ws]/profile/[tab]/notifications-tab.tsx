'use client';

// Profile > Notifications (D-281, D-282): which approval alerts the member gets by email and in
// the browser, and the browsers they turned alerts on in. Browser alerts appear only when the
// installation has VAPID keys (`pushKey`). Turning them on registers /sw.js, asks the browser for
// permission and stores its subscription; turning them off removes it on both sides.

import type { AlertSettingsView } from '@weir/core';
import {
  ALERT_KIND_HINTS,
  ALERT_KIND_LABELS,
  type AlertPreferences,
  APPROVAL_ALERT_KINDS,
  type ApprovalAlertKind,
  PUSH_COPY,
  type PushDeviceView,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@weir/ui';
import { BellOff, BellRing, CircleAlert, CircleCheck, Loader2, Smartphone } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  addPushDeviceAction,
  removePushDeviceAction,
  saveAlertPreferencesAction,
} from '../../../../../actions/alerts';
import { base64UrlBytes, deviceLabelFor, subscriptionInput } from '../../../../../lib/alerts/push';
import { formatDateTime } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';

type BrowserState =
  | { kind: 'checking' }
  | { kind: 'unsupported' }
  | { kind: 'blocked' }
  | { kind: 'off' }
  | { kind: 'on'; endpoint: string };

const supportsPush = () =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

export function NotificationsTab({
  params,
  initial,
  email,
  timeZone,
}: {
  params: TenantParams;
  initial: AlertSettingsView;
  email: string;
  timeZone: string;
}) {
  const router = useRouter();
  const pushKey = initial.pushKey;
  const [prefs, setPrefs] = useState<AlertPreferences>(initial.preferences);
  const [saving, setSaving] = useState(false);
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((kind) => b.includes(kind));
  const dirty =
    !same(prefs.email, initial.preferences.email) || !same(prefs.push, initial.preferences.push);

  const toggle = (channel: keyof AlertPreferences, kind: ApprovalAlertKind, on: boolean) =>
    setPrefs((current) => {
      const kinds = new Set(current[channel]);
      if (on) kinds.add(kind);
      else kinds.delete(kind);
      return {
        ...current,
        [channel]: APPROVAL_ALERT_KINDS.filter((k) => kinds.has(k)),
      };
    });

  async function save() {
    if (saving) return;
    setSaving(true);
    const result = await saveAlertPreferencesAction(params, prefs);
    setSaving(false);
    if (result.ok) {
      setPrefs(result.value);
      toast.success('Notifications saved');
      router.refresh();
    } else {
      toast.error('Could not save your notifications', { description: result.error });
    }
  }

  return (
    <div className="max-w-[760px] space-y-6">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>
              <h2>Approval alerts</h2>
            </CardTitle>
            <CardDescription>
              The bell always shows these. Choose where else to hear about them. Emails go to{' '}
              {email} and say only the approval’s title, its flow, the SLA and a link.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <table className="w-full text-[13.5px]">
            <caption className="sr-only">Approval alerts by email and in the browser</caption>
            <thead>
              <tr className="text-left text-muted-foreground text-xs">
                <th scope="col" className="pb-2 font-medium">
                  Alert
                </th>
                <th scope="col" className="w-20 pb-2 text-center font-medium">
                  Email
                </th>
                {pushKey ? (
                  <th scope="col" className="w-20 pb-2 text-center font-medium">
                    Browser
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {APPROVAL_ALERT_KINDS.map((kind) => (
                <tr key={kind} className="border-t">
                  <th scope="row" className="py-3 pr-3 text-left font-normal">
                    <span className="block font-medium">{ALERT_KIND_LABELS[kind]}</span>
                    <span className="block text-muted-foreground text-xs">
                      {ALERT_KIND_HINTS[kind]}
                    </span>
                  </th>
                  <td className="py-3 text-center">
                    <Checkbox
                      aria-label={`${ALERT_KIND_LABELS[kind]} by email`}
                      checked={prefs.email.includes(kind)}
                      disabled={saving}
                      onCheckedChange={(value) => toggle('email', kind, value === true)}
                    />
                  </td>
                  {pushKey ? (
                    <td className="py-3 text-center">
                      <Checkbox
                        aria-label={`${ALERT_KIND_LABELS[kind]} in the browser`}
                        checked={prefs.push.includes(kind)}
                        disabled={saving}
                        onCheckedChange={(value) => toggle('push', kind, value === true)}
                      />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
        <CardFooter>
          <Button onClick={() => void save()} disabled={saving || !dirty}>
            {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save
          </Button>
        </CardFooter>
      </Card>

      {pushKey ? (
        <BrowserAlertsCard
          params={params}
          pushKey={pushKey}
          devices={initial.devices}
          timeZone={timeZone}
        />
      ) : null}
    </div>
  );
}

function BrowserAlertsCard({
  params,
  pushKey,
  devices,
  timeZone,
}: {
  params: TenantParams;
  pushKey: string;
  devices: PushDeviceView[];
  timeZone: string;
}) {
  const router = useRouter();
  const [state, setState] = useState<BrowserState>({ kind: 'checking' });
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<PushDeviceView | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!supportsPush()) {
        if (!cancelled) setState({ kind: 'unsupported' });
        return;
      }
      if (Notification.permission === 'denied') {
        if (!cancelled) setState({ kind: 'blocked' });
        return;
      }
      const subscription = await currentSubscription().catch(() => null);
      if (cancelled) return;
      setState(subscription ? { kind: 'on', endpoint: subscription.endpoint } : { kind: 'off' });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function turnOn() {
    if (busy) return;
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? { kind: 'blocked' } : { kind: 'off' });
        return;
      }
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlBytes(pushKey),
        }));
      const result = await addPushDeviceAction(
        params,
        subscriptionInput(subscription.toJSON(), deviceLabelFor(navigator.userAgent)),
      );
      if (!result.ok) {
        toast.error('Could not turn on browser alerts', { description: result.error });
        return;
      }
      setState({ kind: 'on', endpoint: subscription.endpoint });
      toast.success(PUSH_COPY.turnedOn);
      router.refresh();
    } catch {
      toast.error('Could not turn on browser alerts', {
        description: 'The browser did not allow it. Try again.',
      });
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    if (busy || state.kind !== 'on') return;
    setBusy(true);
    try {
      const subscription = await currentSubscription().catch(() => null);
      await subscription?.unsubscribe().catch(() => false);
      const result = await removePushDeviceAction(params, { endpoint: state.endpoint });
      if (!result.ok) {
        toast.error('Could not turn off browser alerts', { description: result.error });
        return;
      }
      setState({ kind: 'off' });
      toast.success(PUSH_COPY.turnedOff);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove(device: PushDeviceView) {
    setBusy(true);
    const result = await removePushDeviceAction(params, { id: device.id });
    setBusy(false);
    setRemoving(null);
    if (result.ok) {
      toast.success(PUSH_COPY.removed);
      router.refresh();
    } else {
      toast.error('Could not remove the device', { description: result.error });
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>{PUSH_COPY.heading}</h2>
          </CardTitle>
          <CardDescription>
            Alerts on this computer or phone, even when Weir is not open. They show the alert and
            the flow only.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-[13.5px]" role="status">
            {state.kind === 'checking' ? (
              <>
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Checking this browser
              </>
            ) : state.kind === 'on' ? (
              <>
                <CircleCheck aria-hidden="true" className="size-4 text-success" />
                {PUSH_COPY.on}
              </>
            ) : state.kind === 'off' ? (
              <>
                <BellOff aria-hidden="true" className="size-4 text-muted-foreground" />
                {PUSH_COPY.off}
              </>
            ) : (
              <>
                <CircleAlert aria-hidden="true" className="size-4 text-warning" />
                {state.kind === 'blocked' ? PUSH_COPY.blocked : PUSH_COPY.unsupported}
              </>
            )}
          </p>
          {state.kind === 'off' ? (
            <Button onClick={() => void turnOn()} disabled={busy}>
              {busy ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <BellRing aria-hidden="true" />
              )}
              {PUSH_COPY.turnOn}
            </Button>
          ) : state.kind === 'on' ? (
            <Button variant="outline" onClick={() => void turnOff()} disabled={busy}>
              {busy ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <BellOff aria-hidden="true" />
              )}
              {PUSH_COPY.turnOff}
            </Button>
          ) : null}
        </div>

        {devices.length > 0 ? (
          <ul aria-label="Devices with browser alerts" className="divide-y rounded-lg border">
            {devices.map((device) => (
              <li key={device.id} className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
                <Smartphone aria-hidden="true" className="size-4 flex-none text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-[13.5px]">{device.deviceLabel}</p>
                  <p className="truncate text-muted-foreground text-xs">
                    {device.endpointHost} ·{' '}
                    {device.lastDeliveredAt
                      ? `last alert ${formatDateTime(device.lastDeliveredAt, timeZone)}`
                      : `added ${formatDateTime(device.createdAt, timeZone)}`}
                  </p>
                  {device.lastError ? (
                    <Badge variant="warning" className="mt-1">
                      <CircleAlert aria-hidden="true" />
                      {device.lastError}
                    </Badge>
                  ) : null}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setRemoving(device)}
                  disabled={busy}
                  aria-label={`Remove ${device.deviceLabel}`}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>

      <Dialog open={removing !== null} onOpenChange={(open) => (open ? null : setRemoving(null))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.deviceLabel}?</DialogTitle>
            <DialogDescription>
              This device stops getting browser alerts. You can turn them on again from that
              browser.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => (removing ? void remove(removing) : undefined)}
              disabled={busy}
            >
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Remove device
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
