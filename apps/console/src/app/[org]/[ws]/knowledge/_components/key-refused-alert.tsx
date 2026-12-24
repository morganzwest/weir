// Knowledge page banner (R5, D-213): the last index pass of a source failed because the
// embedding provider refused the API key. Names the provider and links to the fix.

import { KNOWLEDGE_COPY } from '@weir/schemas';
import { Alert, AlertDescription, AlertTitle } from '@weir/ui';
import { KeyRound } from 'lucide-react';
import { ProviderSettingsText } from '../../../../../components/provider-settings-text';

export function KeyRefusedAlert({ provider, base }: { provider: string | null; base: string }) {
  return (
    <Alert variant="danger" className="mb-4" data-testid="knowledge-key-refused">
      <KeyRound aria-hidden="true" />
      <AlertTitle>{KNOWLEDGE_COPY.keyRefusedTitle(provider)}</AlertTitle>
      <AlertDescription>
        <ProviderSettingsText text={KNOWLEDGE_COPY.keyRefusedText} base={base} />
      </AlertDescription>
    </Alert>
  );
}
