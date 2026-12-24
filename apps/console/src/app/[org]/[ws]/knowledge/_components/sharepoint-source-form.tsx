'use client';

// "Add a knowledge source", Connect a plug-in tab (prototype agents-pages §6, D-250): SharePoint in
// two steps. Step 1 takes the site URL and the customer's Microsoft Entra app (directory ID, client
// ID, client secret) and finds the site and its document libraries; nothing is stored. Step 2 names
// the source and ticks the libraries to read, each whole or one folder in it; "Connect and sync"
// stores the source (the secret sealed by the vault) and queues the first sync. The browser holds
// the secret only until the dialog closes; it never comes back from the server.

import {
  KNOWLEDGE_COPY,
  KNOWLEDGE_LIMITS,
  SHAREPOINT_COPY,
  SHAREPOINT_LIMITS,
  type SharepointSiteInspection,
} from '@weir/schemas';
import { Button, Checkbox, DialogClose, DialogFooter, Input, Label } from '@weir/ui';
import { Building2, Loader2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  connectSharepointSourceAction,
  inspectSharepointSiteAction,
} from '../../../../../actions/knowledge';
import {
  connectTargets,
  defaultSourceName,
  folderErrors,
} from '../../../../../lib/knowledge/sharepoint';
import type { TenantParams } from '../../../../../server/tenant-context';
import {
  FieldError,
  type FieldErrors,
  FormAlert,
  focusFirstInvalid,
  TextField,
  withoutError,
} from '../../developers/_components/integration-form';

const SITE_FIELDS = ['siteUrl', 'tenantId', 'clientId', 'clientSecret'] as const;
type SiteField = (typeof SITE_FIELDS)[number];

const REQUIRED: Record<SiteField, string> = {
  siteUrl: SHAREPOINT_COPY.siteUrl,
  tenantId: SHAREPOINT_COPY.tenantId,
  clientId: SHAREPOINT_COPY.clientId,
  clientSecret: SHAREPOINT_COPY.clientSecret,
};

/** Splits server field errors into the step-1 fields and the rest. */
function siteErrors(fieldErrors: Record<string, string> | undefined): FieldErrors {
  const errors: FieldErrors = {};
  for (const field of SITE_FIELDS) {
    const message = fieldErrors?.[field];
    if (message) errors[field] = message;
  }
  return errors;
}

export function SharepointSourceForm({
  params,
  busy,
  onBusyChange,
  onConnected,
}: {
  params: TenantParams;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onConnected: (source: { id: string; name: string }) => void;
}) {
  const formId = `${useId()}-sharepoint`;
  const [site, setSite] = useState<Record<SiteField, string>>({
    siteUrl: '',
    tenantId: '',
    clientId: '',
    clientSecret: '',
  });
  const [inspection, setInspection] = useState<SharepointSiteInspection | null>(null);
  const [name, setName] = useState('');
  /** Ticked libraries: library ID to the folder typed ('' reads the whole library). */
  const [chosen, setChosen] = useState<ReadonlyMap<string, string>>(new Map());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const clear = (field: string) => setErrors((current) => withoutError(current, field));

  const credentials = () => ({
    siteUrl: site.siteUrl.trim(),
    tenantId: site.tenantId.trim(),
    clientId: site.clientId.trim(),
    clientSecret: site.clientSecret.trim(),
  });

  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const local: FieldErrors = {};
    for (const field of SITE_FIELDS) {
      if (site[field].trim() === '') local[field] = REQUIRED[field];
    }
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    onBusyChange(true);
    const result = await inspectSharepointSiteAction(params, credentials()).catch(() => null);
    onBusyChange(false);
    if (!result) {
      setFormError(SHAREPOINT_COPY.unreachable);
      return;
    }
    if (!result.ok) {
      const fields = siteErrors(result.fieldErrors);
      setErrors(fields);
      setFormError(Object.keys(fields).length > 0 ? null : result.error);
      focusFirstInvalid(formId);
      return;
    }
    setErrors({});
    setInspection(result.value);
    setName((current) => current.trim() || defaultSourceName(result.value.siteName));
    const [only] = result.value.libraries;
    setChosen(result.value.libraries.length === 1 && only ? new Map([[only.id, '']]) : new Map());
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!inspection) return;
    setFormError(null);
    const targets = connectTargets(inspection.libraries, chosen);
    const local: FieldErrors = {};
    if (name.trim() === '') local.name = KNOWLEDGE_COPY.nameRequired;
    if (targets.length === 0) local.targets = SHAREPOINT_COPY.chooseLibrary;
    else if (targets.length > SHAREPOINT_LIMITS.maxTargets) {
      local.targets = SHAREPOINT_COPY.tooManyTargets;
    }
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    onBusyChange(true);
    const result = await connectSharepointSourceAction(params, {
      ...credentials(),
      name: name.trim(),
      targets,
    }).catch(() => null);
    onBusyChange(false);
    if (!result) {
      setFormError(SHAREPOINT_COPY.unreachable);
      return;
    }
    if (!result.ok) {
      const fields = siteErrors(result.fieldErrors);
      if (Object.keys(fields).length > 0) {
        // The app or site stopped working between the steps: back to step 1 with the reason.
        setInspection(null);
        setErrors(fields);
      } else {
        const folders = folderErrors(result.fieldErrors, targets);
        const next: FieldErrors = {};
        if (result.fieldErrors?.name) next.name = result.fieldErrors.name;
        if (folders.list) next.targets = folders.list;
        for (const [libraryId, message] of Object.entries(folders.byLibrary)) {
          next[`folder:${libraryId}`] = message;
        }
        setErrors(next);
        setFormError(Object.keys(next).length > 0 ? null : result.error);
      }
      focusFirstInvalid(formId);
      return;
    }
    onConnected({ id: result.value.id, name: name.trim() });
  }

  const footer = (label: string, disabled = false) => (
    <DialogFooter>
      <DialogClose asChild>
        <Button type="button" variant="outline" disabled={busy}>
          Cancel
        </Button>
      </DialogClose>
      <Button type="submit" form={formId} disabled={busy || disabled} aria-disabled={busy}>
        {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
        {label}
      </Button>
    </DialogFooter>
  );

  const plugin = (
    <div className="flex items-start gap-3 rounded-lg border px-3 py-2.5">
      <Building2 aria-hidden="true" className="mt-0.5 size-4 flex-none text-muted-foreground" />
      <div className="grid min-w-0 gap-0.5">
        <p className="font-medium text-sm">{SHAREPOINT_COPY.tab}</p>
        <p className="text-[12.5px] text-muted-foreground">{SHAREPOINT_COPY.pluginDetail}</p>
      </div>
    </div>
  );

  if (inspection === null) {
    return (
      <form id={formId} className="grid gap-4" onSubmit={(event) => void find(event)} noValidate>
        {plugin}
        <div className="grid gap-1.5 text-[13px] text-muted-foreground">
          <p>{SHAREPOINT_COPY.intro}</p>
          <p>{SHAREPOINT_COPY.setupHint}</p>
        </div>
        <TextField
          formId={formId}
          name="siteUrl"
          label={SHAREPOINT_COPY.siteUrlLabel}
          type="url"
          mono
          placeholder={SHAREPOINT_COPY.siteUrlPlaceholder}
          value={site.siteUrl}
          error={errors.siteUrl}
          onChange={(value) => {
            setSite((s) => ({ ...s, siteUrl: value }));
            clear('siteUrl');
          }}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            formId={formId}
            name="tenantId"
            label={SHAREPOINT_COPY.tenantIdLabel}
            mono
            placeholder="00000000-0000-0000-0000-000000000000"
            value={site.tenantId}
            error={errors.tenantId}
            onChange={(value) => {
              setSite((s) => ({ ...s, tenantId: value }));
              clear('tenantId');
            }}
          />
          <TextField
            formId={formId}
            name="clientId"
            label={SHAREPOINT_COPY.clientIdLabel}
            mono
            placeholder="00000000-0000-0000-0000-000000000000"
            value={site.clientId}
            error={errors.clientId}
            onChange={(value) => {
              setSite((s) => ({ ...s, clientId: value }));
              clear('clientId');
            }}
          />
        </div>
        <TextField
          formId={formId}
          name="clientSecret"
          label={SHAREPOINT_COPY.clientSecretLabel}
          type="password"
          mono
          hint={SHAREPOINT_COPY.clientSecretHint}
          value={site.clientSecret}
          error={errors.clientSecret}
          onChange={(value) => {
            setSite((s) => ({ ...s, clientSecret: value }));
            clear('clientSecret');
          }}
        />
        <FormAlert message={formError} />
        {footer(SHAREPOINT_COPY.findSite)}
      </form>
    );
  }

  const folderHintId = `${formId}-folder-hint`;
  const listErrorId = `${formId}-targets-error`;
  return (
    <form id={formId} className="grid gap-4" onSubmit={(event) => void connect(event)} noValidate>
      {plugin}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
        <p className="min-w-0 text-[13px]">
          <span className="font-medium">{inspection.siteName}</span>
          <span className="block truncate font-mono text-[12px] text-muted-foreground">
            {inspection.siteUrl}
          </span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={busy}
          onClick={() => {
            setInspection(null);
            setErrors({});
            setFormError(null);
          }}
        >
          {SHAREPOINT_COPY.changeSite}
        </Button>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${formId}-name`}>{SHAREPOINT_COPY.nameLabel}</Label>
        <Input
          id={`${formId}-name`}
          value={name}
          maxLength={KNOWLEDGE_LIMITS.nameMax}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? `${formId}-name-error` : undefined}
          onChange={(event) => {
            setName(event.target.value);
            clear('name');
          }}
        />
        <FieldError id={`${formId}-name-error`} message={errors.name} />
      </div>
      <fieldset
        className="grid gap-2"
        aria-describedby={[folderHintId, errors.targets ? listErrorId : null]
          .filter(Boolean)
          .join(' ')}
      >
        <legend className="mb-1 font-medium text-sm">{SHAREPOINT_COPY.librariesLabel}</legend>
        <p id={folderHintId} className="-mt-1 text-[12.5px] text-muted-foreground">
          {SHAREPOINT_COPY.folderHint}
        </p>
        <FieldError id={listErrorId} message={errors.targets} />
        {inspection.libraries.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{SHAREPOINT_COPY.noLibraries}</p>
        ) : (
          <ul className="grid gap-2.5">
            {inspection.libraries.map((library, index) => {
              const checkboxId = `${formId}-library-${index}`;
              const folderId = `${formId}-folder-${index}`;
              const folderError = errors[`folder:${library.id}`];
              const ticked = chosen.has(library.id);
              return (
                <li key={library.id} className="grid gap-1.5">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={checkboxId}
                      checked={ticked}
                      aria-invalid={errors.targets ? true : undefined}
                      onCheckedChange={(checked) => {
                        setChosen((current) => {
                          const next = new Map(current);
                          if (checked === true) next.set(library.id, current.get(library.id) ?? '');
                          else next.delete(library.id);
                          return next;
                        });
                        clear('targets');
                        clear(`folder:${library.id}`);
                      }}
                    />
                    <Label htmlFor={checkboxId} className="font-normal">
                      {library.name}
                    </Label>
                  </div>
                  {ticked ? (
                    <div className="grid gap-1 pl-6">
                      <Label htmlFor={folderId} className="font-normal text-[12.5px]">
                        {SHAREPOINT_COPY.folderLabel(library.name)}
                      </Label>
                      <Input
                        id={folderId}
                        value={chosen.get(library.id) ?? ''}
                        maxLength={SHAREPOINT_LIMITS.folderPathMax}
                        placeholder={SHAREPOINT_COPY.wholeLibrary}
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono"
                        aria-invalid={folderError ? true : undefined}
                        aria-describedby={
                          folderError ? `${folderHintId} ${folderId}-error` : folderHintId
                        }
                        onChange={(event) => {
                          const value = event.target.value;
                          setChosen((current) => new Map(current).set(library.id, value));
                          clear(`folder:${library.id}`);
                        }}
                      />
                      <FieldError id={`${folderId}-error`} message={folderError} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      <div className="grid gap-1 text-[12.5px] text-muted-foreground">
        <p>{SHAREPOINT_COPY.fileTypes}</p>
        <p>{SHAREPOINT_COPY.mirrored}</p>
      </div>
      <FormAlert message={formError} />
      {footer(SHAREPOINT_COPY.connect, inspection.libraries.length === 0)}
    </form>
  );
}
