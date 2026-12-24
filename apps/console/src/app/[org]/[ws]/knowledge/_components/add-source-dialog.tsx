'use client';

// "Add a knowledge source" (agents-pages §6, D-121, D-250): tabs "Upload files" and "Connect a
// plug-in" (SharePoint, the only plug-in so far). Uploads: the name defaults to the first file's
// name without its extension; the browser checks the count and sizes first so a large upload fails
// fast; the service checks everything again (type by signature, sizes, workspace total). The
// SharePoint tab is its own two-step form (sharepoint-source-form.tsx). The dialog cannot close or
// switch tabs while either is working.

import {
  documentTitle,
  KNOWLEDGE_COPY,
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_UPLOAD_ACCEPT,
  SHAREPOINT_COPY,
} from '@weir/schemas';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useId, useRef, useState } from 'react';
import { addKnowledgeSourceAction } from '../../../../../actions/knowledge';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';
import { fileSize } from './format';
import { SharepointSourceForm } from './sharepoint-source-form';

type Errors = { [K in 'name' | 'files' | 'form']?: string | undefined };
type Tab = 'upload' | 'plugin';

function checkInBrowser(files: readonly File[]): string | undefined {
  if (files.length === 0) return KNOWLEDGE_COPY.noFiles;
  if (files.length > KNOWLEDGE_LIMITS.maxFiles) return KNOWLEDGE_COPY.tooManyFiles;
  const big = files.find((f) => f.size > KNOWLEDGE_LIMITS.maxFileBytes);
  if (big) return `${big.name} is larger than 10 MB.`;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > KNOWLEDGE_LIMITS.maxUploadBytes) return KNOWLEDGE_COPY.uploadTooLarge;
  return undefined;
}

export function AddSourceDialog({
  open,
  onOpenChange,
  params,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  onAdded: (source: { id: string; name: string; kind: 'upload' | 'plugin' }) => void;
}) {
  const ids = {
    name: useId(),
    files: useId(),
    hint: useId(),
    nameError: useId(),
    filesError: useId(),
  };
  const restoreFocus = useReturnFocus(open);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('upload');
  const [pluginBusy, setPluginBusy] = useState(false);
  /** Remounts the SharePoint form (and forgets its secret) each time the dialog closes. */
  const [pluginKey, setPluginKey] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const working = busy || pluginBusy;

  const reset = () => {
    setName('');
    setNameTouched(false);
    setFiles([]);
    setErrors({});
    setTab('upload');
    setPluginKey((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const fileError = checkInBrowser(files);
    const nameError = name.trim() ? undefined : KNOWLEDGE_COPY.nameRequired;
    if (fileError || nameError) {
      setErrors({ files: fileError, name: nameError });
      (nameError ? document.getElementById(ids.name) : fileInput.current)?.focus();
      return;
    }
    setBusy(true);
    setErrors({});
    const form = new FormData();
    form.set('name', name.trim());
    for (const file of files) form.append('files', file, file.name);
    try {
      const result = await addKnowledgeSourceAction(params, form);
      if (result.ok) {
        onAdded({ id: result.value.id, name: name.trim(), kind: 'upload' });
        reset();
        onOpenChange(false);
        return;
      }
      setErrors({
        name: result.fieldErrors?.name,
        files: result.fieldErrors?.files,
        form: result.fieldErrors?.name || result.fieldErrors?.files ? undefined : result.error,
      });
    } catch {
      setErrors({ form: 'The files could not be uploaded. Check your connection and try again.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (working) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
        onCloseAutoFocus={restoreFocus}
      >
        <DialogHeader>
          <DialogTitle>{KNOWLEDGE_COPY.dialogTitle}</DialogTitle>
          <DialogDescription>
            {tab === 'upload'
              ? 'Upload files. Indexing starts as soon as you add them.'
              : 'Connect a system you already use. Weir keeps it in sync.'}
          </DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(value) => !working && setTab(value as Tab)}>
          <TabsList aria-label="How to add the source">
            <TabsTrigger value="upload" disabled={working && tab !== 'upload'}>
              {SHAREPOINT_COPY.uploadTab}
            </TabsTrigger>
            <TabsTrigger value="plugin" disabled={working && tab !== 'plugin'}>
              {SHAREPOINT_COPY.pluginTab}
            </TabsTrigger>
          </TabsList>
          {/* Both panels stay mounted, so switching tabs keeps what was typed or chosen. */}
          <TabsContent value="upload" forceMount hidden={tab !== 'upload'}>
            <form onSubmit={submit} noValidate className="grid gap-4">
              <div className="grid gap-1.5">
                <Label htmlFor={ids.name}>{KNOWLEDGE_COPY.nameLabel}</Label>
                <Input
                  id={ids.name}
                  value={name}
                  maxLength={KNOWLEDGE_LIMITS.nameMax}
                  placeholder={KNOWLEDGE_COPY.namePlaceholder}
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby={errors.name ? ids.nameError : undefined}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNameTouched(true);
                  }}
                />
                <FieldError id={ids.nameError} message={errors.name} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={ids.files}>{KNOWLEDGE_COPY.filesLabel}</Label>
                <Input
                  ref={fileInput}
                  id={ids.files}
                  type="file"
                  multiple
                  accept={KNOWLEDGE_UPLOAD_ACCEPT}
                  aria-invalid={errors.files ? true : undefined}
                  aria-describedby={errors.files ? `${ids.hint} ${ids.filesError}` : ids.hint}
                  onChange={(e) => {
                    const chosen = Array.from(e.target.files ?? []);
                    setFiles(chosen);
                    setErrors((prev) => ({ ...prev, files: undefined }));
                    const first = chosen[0];
                    if (first && (!nameTouched || !name.trim())) {
                      setName(documentTitle(first.name).slice(0, KNOWLEDGE_LIMITS.nameMax));
                    }
                  }}
                />
                <p id={ids.hint} className="text-[13px] text-muted-foreground">
                  {KNOWLEDGE_COPY.filesHint}
                </p>
                {files.length > 0 ? (
                  <ul className="grid gap-0.5 text-[13px]" aria-label="Chosen files">
                    {files.map((file) => (
                      <li key={`${file.name}:${file.size}`} className="flex justify-between gap-3">
                        <span className="truncate">{file.name}</span>
                        <span className="flex-none text-muted-foreground tabular-nums">
                          {fileSize(file.size)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <FieldError id={ids.filesError} message={errors.files} />
              </div>
              {errors.form ? (
                <p role="alert" className="text-[13px] text-danger">
                  {errors.form}
                </p>
              ) : null}
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline" disabled={busy}>
                    Cancel
                  </Button>
                </DialogClose>
                <Button type="submit" disabled={busy} aria-disabled={busy}>
                  {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                  {KNOWLEDGE_COPY.addSource}
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>
          <TabsContent value="plugin" forceMount hidden={tab !== 'plugin'}>
            <SharepointSourceForm
              key={pluginKey}
              params={params}
              busy={pluginBusy}
              onBusyChange={setPluginBusy}
              onConnected={(source) => {
                onAdded({ ...source, kind: 'plugin' });
                reset();
                onOpenChange(false);
              }}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
