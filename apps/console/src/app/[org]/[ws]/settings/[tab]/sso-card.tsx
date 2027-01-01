'use client';

// Settings > General, "Single sign-on" (T7.3, FR-12, D-03, D-38, D-158, gov#18): the values to give
// the identity provider, the IdP itself (metadata URL, metadata XML or manual entry, with the
// attribute mapping and just-in-time provisioning), the DNS-verified email domains, and the switches
// to enable and enforce SSO with a break-glass Owner. Every save writes `sso.updated`.

import type { SsoDomainView, SsoSettings } from '@weir/core';
import {
  SSO_ATTRIBUTE_LABELS,
  SSO_COPY,
  SSO_JIT_ROLES,
  type SsoAttributeMap,
  type SsoJitRole,
} from '@weir/schemas';
import {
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
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Switch,
  Textarea,
  toast,
} from '@weir/ui';
import { Copy, Loader2, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useRef, useState } from 'react';
import {
  addSsoDomainAction,
  removeSsoDomainAction,
  saveSsoConnectionAction,
  updateSsoAccessAction,
  verifySsoDomainAction,
} from '../../../../../actions/sso';
import { FieldError } from '../../contracts/_components/field-error';
import { copyText } from '../../contracts/[id]/copy';

const ROLE_LABELS: Record<SsoJitRole, string> = {
  viewer: 'Viewer',
  approver: 'Approver',
  builder: 'Builder',
};

type Source = 'url' | 'xml' | 'manual';
type Params = { org: string; ws: string };

function formatDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

function CopyField({
  id,
  label,
  value,
  copied = label,
}: {
  id: string;
  label: string;
  value: string;
  /** What the toast names, e.g. "TXT record" for "TXT record for example.com". */
  copied?: string;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input id={id} value={value} readOnly className="font-mono text-xs" />
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => void copyText(value, `${copied} copied`)}
        >
          <Copy aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="border-t pt-5 first:border-t-0 first:pt-0">
      <h3 className="font-medium text-sm">{title}</h3>
      {description ? <p className="mt-1 text-muted-foreground text-sm">{description}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** The section's save button, right-aligned in a footer row (the Organisation card's pattern). */
function SectionFooter({ children }: { children: React.ReactNode }) {
  return <div className="flex justify-end gap-2 border-t pt-4">{children}</div>;
}

export function SsoCard({
  params,
  initial,
  timeZone,
}: {
  params: Params;
  initial: SsoSettings;
  timeZone: string;
}) {
  const [settings, setSettings] = useState(initial);
  const status = settings.enabled ? (
    <StatusBadge status="active" label={settings.enforced ? 'On, enforced' : 'On'} />
  ) : (
    <StatusBadge status="disconnected" label="Off" />
  );

  return (
    <Card className="max-w-[760px]" role="region" aria-labelledby="sso-title">
      <CardHeader>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>
              <h2 id="sso-title">{SSO_COPY.cardTitle}</h2>
            </CardTitle>
            {status}
          </div>
          <CardDescription>{SSO_COPY.cardDescription}</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {settings.canManage ? (
          <>
            <ServiceProviderSection settings={settings} />
            <IdentityProviderForm
              params={params}
              settings={settings}
              timeZone={timeZone}
              onSaved={setSettings}
            />
            <DomainsSection params={params} settings={settings} onChange={setSettings} />
            <AccessSection params={params} settings={settings} onSaved={setSettings} />
          </>
        ) : null}
      </CardContent>
      {settings.canManage ? null : (
        <CardFooter className="mt-1">
          <p className="mr-auto text-muted-foreground text-sm">
            Only owners and admins can change single sign-on.
          </p>
        </CardFooter>
      )}
    </Card>
  );
}

function ServiceProviderSection({ settings }: { settings: SsoSettings }) {
  const base = useId();
  return (
    <Section
      title="Service provider details"
      description="Add Weir to your identity provider as a SAML application with these values."
    >
      <div className="grid gap-3">
        <CopyField id={`${base}-entity`} label="Entity ID" value={settings.sp.entityId} />
        <CopyField id={`${base}-acs`} label="Reply (ACS) URL" value={settings.sp.acsUrl} />
        <CopyField id={`${base}-md`} label="Metadata URL" value={settings.sp.metadataUrl} />
      </div>
    </Section>
  );
}

function IdentityProviderForm({
  params,
  settings,
  timeZone,
  onSaved,
}: {
  params: Params;
  settings: SsoSettings;
  timeZone: string;
  onSaved: (next: SsoSettings) => void;
}) {
  const base = useId();
  const id = (key: string) => `${base}-${key}`;
  const current = settings.connection;
  const [source, setSource] = useState<Source>(
    current?.metadataUrl ? 'url' : current ? 'manual' : 'url',
  );
  const [metadataUrl, setMetadataUrl] = useState(current?.metadataUrl ?? '');
  const [metadataXml, setMetadataXml] = useState('');
  const [entityId, setEntityId] = useState(current?.idpEntityId ?? '');
  const [ssoUrl, setSsoUrl] = useState(current?.idpSsoUrl ?? '');
  const [certificate, setCertificate] = useState('');
  const [map, setMap] = useState<SsoAttributeMap>(
    current?.attributeMap ?? settings.defaultAttributeMap,
  );
  const [jitEnabled, setJitEnabled] = useState(current?.jitEnabled ?? true);
  const [jitRole, setJitRole] = useState<SsoJitRole>(current?.jitDefaultRole ?? 'viewer');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    const result = await saveSsoConnectionAction(params, {
      source,
      metadataUrl,
      metadataXml,
      idpEntityId: entityId,
      idpSsoUrl: ssoUrl,
      // Manual entry keeps the stored certificate unless a new one is pasted.
      certificate: certificate || undefined,
      attributeMap: map,
      jitEnabled,
      jitDefaultRole: jitRole,
    });
    setSaving(false);
    if (!result.ok) {
      setErrors(result.fields ?? {});
      toast.error(result.error);
      return;
    }
    setErrors({});
    setMetadataXml('');
    setCertificate('');
    onSaved(result.value);
    if (result.value.connection) {
      setEntityId(result.value.connection.idpEntityId);
      setSsoUrl(result.value.connection.idpSsoUrl);
    }
    toast.success(SSO_COPY.saved);
  }

  const field = (key: string) => ({
    'aria-invalid': errors[key] ? true : undefined,
    'aria-describedby': errors[key] ? `${id(key)}-error` : undefined,
  });

  return (
    <Section
      title="Identity provider"
      description="Use your provider’s federation metadata, or enter the values by hand."
    >
      <form onSubmit={onSubmit} noValidate aria-label="Identity provider" className="grid gap-4">
        <RadioGroup
          value={source}
          onValueChange={(value) => {
            setSource(value as Source);
            setErrors({});
          }}
          aria-label="Configuration source"
          className="flex flex-wrap gap-4"
        >
          {(
            [
              ['url', 'Metadata URL'],
              ['xml', 'Metadata XML'],
              ['manual', 'Enter manually'],
            ] as const
          ).map(([value, label]) => (
            <div key={value} className="flex items-center gap-2">
              <RadioGroupItem id={id(`source-${value}`)} value={value} />
              <Label htmlFor={id(`source-${value}`)}>{label}</Label>
            </div>
          ))}
        </RadioGroup>

        {source === 'url' ? (
          <div className="grid gap-1.5">
            <Label htmlFor={id('metadataUrl')}>Metadata URL</Label>
            <Input
              id={id('metadataUrl')}
              type="url"
              value={metadataUrl}
              placeholder="https://login.microsoftonline.com/…/federationmetadata.xml"
              onChange={(e) => setMetadataUrl(e.target.value)}
              {...field('metadataUrl')}
            />
            <FieldError id={`${id('metadataUrl')}-error`} message={errors.metadataUrl} />
          </div>
        ) : null}

        {source === 'xml' ? (
          <div className="grid gap-1.5">
            <Label htmlFor={id('metadataXml')}>Metadata XML</Label>
            <Textarea
              id={id('metadataXml')}
              value={metadataXml}
              rows={6}
              className="font-mono text-xs"
              placeholder="<EntityDescriptor …>"
              onChange={(e) => setMetadataXml(e.target.value)}
              {...field('metadataXml')}
            />
            <FieldError id={`${id('metadataXml')}-error`} message={errors.metadataXml} />
          </div>
        ) : null}

        {source === 'manual' ? (
          <>
            <div className="grid gap-1.5">
              <Label htmlFor={id('idpEntityId')}>Identity provider entity ID</Label>
              <Input
                id={id('idpEntityId')}
                value={entityId}
                onChange={(e) => setEntityId(e.target.value)}
                {...field('idpEntityId')}
              />
              <FieldError id={`${id('idpEntityId')}-error`} message={errors.idpEntityId} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={id('idpSsoUrl')}>Sign-in URL</Label>
              <Input
                id={id('idpSsoUrl')}
                type="url"
                value={ssoUrl}
                onChange={(e) => setSsoUrl(e.target.value)}
                {...field('idpSsoUrl')}
              />
              <FieldError id={`${id('idpSsoUrl')}-error`} message={errors.idpSsoUrl} />
            </div>
          </>
        ) : null}

        {source !== 'url' && source !== 'xml' ? (
          <div className="grid gap-1.5">
            <Label htmlFor={id('certificate')}>Signing certificate</Label>
            <Textarea
              id={id('certificate')}
              value={certificate}
              rows={4}
              className="font-mono text-xs"
              placeholder="-----BEGIN CERTIFICATE-----"
              onChange={(e) => setCertificate(e.target.value)}
              {...field('certificate')}
            />
            <FieldError id={`${id('certificate')}-error`} message={errors.certificate} />
          </div>
        ) : null}

        {current ? (
          <div className="grid gap-1 text-sm">
            <span className="text-muted-foreground">Current signing certificates</span>
            <ul className="grid gap-1">
              {current.certificates.map((cert) => (
                <li key={cert.fingerprint} className="break-all font-mono text-xs">
                  {cert.fingerprint}{' '}
                  <span className="font-sans text-muted-foreground">
                    (expires {formatDate(cert.expiresAt, timeZone)})
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <fieldset className="grid gap-3 sm:grid-cols-2">
          <legend className="mb-2 font-medium text-sm">Attribute mapping</legend>
          {(Object.keys(SSO_ATTRIBUTE_LABELS) as (keyof SsoAttributeMap)[]).map((key) => (
            <div key={key} className="grid content-start gap-1.5">
              <Label htmlFor={id(`map-${key}`)}>{SSO_ATTRIBUTE_LABELS[key]}</Label>
              <Input
                id={id(`map-${key}`)}
                value={map[key]}
                className="font-mono text-xs"
                onChange={(e) => setMap({ ...map, [key]: e.target.value })}
                {...field(`attributeMap.${key}`)}
              />
              <FieldError
                id={`${id(`attributeMap.${key}`)}-error`}
                message={errors[`attributeMap.${key}`]}
              />
            </div>
          ))}
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-start gap-3">
            <Switch
              id={id('jit')}
              checked={jitEnabled}
              onCheckedChange={setJitEnabled}
              aria-describedby={`${id('jit')}-hint`}
            />
            <div className="grid gap-1">
              <Label htmlFor={id('jit')}>Create accounts on first sign-in</Label>
              <p id={`${id('jit')}-hint`} className="text-muted-foreground text-xs">
                People from your verified domains join with the default role.
              </p>
            </div>
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('role')}>Default role</Label>
            <Select
              value={jitRole}
              disabled={!jitEnabled}
              onValueChange={(value) => setJitRole(value as SsoJitRole)}
            >
              <SelectTrigger id={id('role')} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SSO_JIT_ROLES.map((role) => (
                  <SelectItem key={role} value={role}>
                    {ROLE_LABELS[role]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <SectionFooter>
          <Button type="submit" disabled={saving}>
            {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save identity provider
          </Button>
        </SectionFooter>
      </form>
    </Section>
  );
}

function DomainsSection({
  params,
  settings,
  onChange,
}: {
  params: Params;
  settings: SsoSettings;
  onChange: (next: SsoSettings) => void;
}) {
  const base = useId();
  const [domain, setDomain] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [removing, setRemoving] = useState<SsoDomainView>();
  // The dialog keeps naming the domain while it fades out after `removing` clears.
  const lastRemoving = useRef<SsoDomainView>(undefined);
  if (removing) lastRemoving.current = removing;
  const removingShown = removing ?? lastRemoving.current;

  const replace = (view: SsoDomainView) =>
    onChange({
      ...settings,
      domains: [...settings.domains.filter((d) => d.domain !== view.domain), view].sort((a, b) =>
        a.domain.localeCompare(b.domain),
      ),
    });

  async function add(event: FormEvent) {
    event.preventDefault();
    setBusy('add');
    const result = await addSsoDomainAction(params, { domain });
    setBusy(undefined);
    if (!result.ok) {
      setError(result.fields?.domain ?? result.error);
      return;
    }
    setError(undefined);
    setDomain('');
    replace(result.value);
    toast.success(SSO_COPY.domainAdded, { description: 'Publish the TXT record, then verify.' });
  }

  async function verify(view: SsoDomainView) {
    setBusy(view.domain);
    const result = await verifySsoDomainAction(params, { domain: view.domain });
    setBusy(undefined);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    replace(result.value);
    toast.success(SSO_COPY.domainVerified, { description: view.domain });
  }

  async function remove() {
    if (!removing) return;
    setBusy(removing.domain);
    const result = await removeSsoDomainAction(params, { domain: removing.domain });
    setBusy(undefined);
    setRemoving(undefined);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onChange(result.value);
    toast.success(SSO_COPY.domainRemoved);
  }

  return (
    <Section
      title="Domains"
      description="Prove each email domain with a DNS TXT record. People sign in with SSO only from verified domains."
    >
      {settings.domains.length > 0 ? (
        <ul className="mb-4 grid gap-3" aria-label="Domains">
          {settings.domains.map((view) => (
            <li key={view.domain} className="grid gap-2 rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium font-mono text-sm">{view.domain}</span>
                <div className="flex items-center gap-2">
                  {view.verified ? (
                    <StatusBadge status="active" label="Verified" />
                  ) : (
                    <StatusBadge status="pending" label="Not verified" />
                  )}
                  {!view.verified ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy === view.domain}
                      onClick={() => verify(view)}
                    >
                      {busy === view.domain ? (
                        <Loader2 aria-hidden="true" className="animate-spin" />
                      ) : null}
                      Verify
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove ${view.domain}`}
                    onClick={() => setRemoving(view)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </div>
              {!view.verified ? (
                <CopyField
                  id={`${base}-${view.domain}`}
                  label={`TXT record for ${view.domain}`}
                  copied="TXT record"
                  value={view.record}
                />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <form onSubmit={add} noValidate aria-label="Add domain" className="grid gap-1.5">
        <Label htmlFor={`${base}-domain`}>Domain</Label>
        <div className="flex gap-2">
          <Input
            id={`${base}-domain`}
            value={domain}
            placeholder="example.com"
            onChange={(e) => {
              setDomain(e.target.value);
              setError(undefined);
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${base}-domain-error` : undefined}
          />
          <Button type="submit" variant="outline" disabled={busy === 'add'}>
            Add domain
          </Button>
        </div>
        <FieldError id={`${base}-domain-error`} message={error} />
      </form>
      <Dialog
        open={removing !== undefined}
        onOpenChange={(open) => !open && busy === undefined && setRemoving(undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removingShown?.domain}?</DialogTitle>
            <DialogDescription>
              People from this domain can no longer sign in with SSO. If it is the last verified
              domain, single sign-on and enforcement turn off.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy !== undefined}
              onClick={() => setRemoving(undefined)}
            >
              Cancel
            </Button>
            <Button variant="destructive" onClick={remove} disabled={busy !== undefined}>
              {busy !== undefined ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Remove domain
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function AccessSection({
  params,
  settings,
  onSaved,
}: {
  params: Params;
  settings: SsoSettings;
  onSaved: (next: SsoSettings) => void;
}) {
  const base = useId();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [enforced, setEnforced] = useState(settings.enforced);
  const [breakGlass, setBreakGlass] = useState<string>(
    settings.connection?.breakGlassUserId ?? settings.owners[0]?.userId ?? '',
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [understood, setUnderstood] = useState(false);
  // Follow server changes (removing the last verified domain turns SSO and enforcement off).
  const serverAccess = `${settings.enabled}:${settings.enforced}:${settings.connection?.breakGlassUserId ?? ''}`;
  const [seenAccess, setSeenAccess] = useState(serverAccess);
  if (serverAccess !== seenAccess) {
    setSeenAccess(serverAccess);
    setEnabled(settings.enabled);
    setEnforced(settings.enforced);
    setBreakGlass(settings.connection?.breakGlassUserId ?? settings.owners[0]?.userId ?? '');
  }
  const verifiedDomains = settings.domains.filter((d) => d.verified).map((d) => d.domain);

  async function save(confirmEnforce: boolean) {
    setSaving(true);
    const result = await updateSsoAccessAction(params, {
      enabled,
      enforced: enabled && enforced,
      breakGlassUserId: breakGlass || null,
      confirmEnforce,
    });
    setSaving(false);
    setConfirming(false);
    setUnderstood(false);
    if (!result.ok) {
      setErrors(result.fields ?? {});
      toast.error(result.error);
      return;
    }
    setErrors({});
    setEnabled(result.value.enabled);
    setEnforced(result.value.enforced);
    onSaved(result.value);
    toast.success(SSO_COPY.saved);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (enabled && enforced && !settings.enforced) setConfirming(true);
    else void save(false);
  }

  const owner = settings.owners.find((o) => o.userId === breakGlass);

  return (
    <Section title="Access">
      <form onSubmit={onSubmit} noValidate aria-label="Access" className="grid gap-4">
        <div className="flex items-start gap-3">
          <Switch
            id={`${base}-enabled`}
            checked={enabled}
            disabled={!settings.connection}
            onCheckedChange={(value) => {
              setEnabled(value);
              if (!value) setEnforced(false);
            }}
            aria-describedby={`${base}-enabled-hint`}
          />
          <div className="grid gap-1">
            <Label htmlFor={`${base}-enabled`}>Enable single sign-on</Label>
            <p id={`${base}-enabled-hint`} className="text-muted-foreground text-xs">
              {settings.connection
                ? 'Shows SAML SSO sign-in for people from your verified domains.'
                : SSO_COPY.configureFirst}
            </p>
            <FieldError id={`${base}-enabled-error`} message={errors.enabled} />
          </div>
        </div>
        <div className="flex items-start gap-3">
          <Switch
            id={`${base}-enforced`}
            checked={enabled && enforced}
            disabled={!enabled}
            onCheckedChange={setEnforced}
            aria-describedby={`${base}-enforced-hint`}
          />
          <div className="grid gap-1">
            <Label htmlFor={`${base}-enforced`}>Enforce SSO</Label>
            <p id={`${base}-enforced-hint`} className="text-muted-foreground text-xs">
              People from your verified domains can sign in only with SSO, not with a password or
              passkey, except for one break-glass owner.
            </p>
            <FieldError id={`${base}-enforced-error`} message={errors.enforced} />
          </div>
        </div>
        {enabled && enforced ? (
          <div className="grid gap-1.5 sm:max-w-sm">
            <Label htmlFor={`${base}-breakglass`}>Break-glass owner</Label>
            <Select value={breakGlass} onValueChange={setBreakGlass}>
              <SelectTrigger
                id={`${base}-breakglass`}
                className="w-full"
                aria-describedby={`${base}-breakglass-hint`}
              >
                <SelectValue placeholder="Choose an owner" />
              </SelectTrigger>
              <SelectContent>
                {settings.owners.map((o) => (
                  <SelectItem key={o.userId} value={o.userId}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={`${base}-breakglass-hint`} className="text-muted-foreground text-xs">
              Can still sign in with a password and authenticator, or a passkey, if your identity
              provider is unavailable. Needs two-factor.
            </p>
            <FieldError id={`${base}-breakglass-error`} message={errors.breakGlassUserId} />
          </div>
        ) : null}
        <SectionFooter>
          <Button type="submit" disabled={saving}>
            {saving && !confirming ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save access
          </Button>
        </SectionFooter>
      </form>
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (saving) return;
          setConfirming(open);
          if (!open) setUnderstood(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Enforce single sign-on?</DialogTitle>
            <DialogDescription>
              People with {verifiedDomains.join(', ') || 'your verified domains'} email addresses
              can no longer sign in with a password or passkey, and anyone who did is signed out
              now. Only {owner?.name ?? 'the break-glass owner'} can still sign in that way.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${base}-understood`}
              checked={understood}
              onCheckedChange={(value) => setUnderstood(value === true)}
            />
            <Label htmlFor={`${base}-understood`} className="font-normal">
              Members of these domains must use single sign-on
            </Label>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => {
                setConfirming(false);
                setUnderstood(false);
              }}
            >
              Cancel
            </Button>
            <Button onClick={() => save(true)} disabled={!understood || saving}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Enforce SSO
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
