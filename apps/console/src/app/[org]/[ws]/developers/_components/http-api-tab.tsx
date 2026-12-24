'use client';

// Developers > HTTP API (T7.6, prototype gov-pages.md §3.3, SPEC §8, D-87, D-161): the send-an-event
// call, the real 202 shape, every other v1 endpoint with its scope, and the OpenAPI document.
// The TypeScript SDK lives on its own tab (D-202); this tab links to it.

import { Badge, Button, Card, CardContent, JsonView } from '@weir/ui';
import { Copy, FileJson } from 'lucide-react';
import Link from 'next/link';
import {
  OTHER_ENDPOINTS,
  SAMPLE_ACCEPTED,
  SEND_EVENT_NOTE,
  sendEventCurl,
} from '../../../../../lib/developers/http-api';
import { CardHead } from '../../contracts/_components/card-head';
import { copyText } from '../../contracts/[id]/copy';
import { CodeBlock } from './code-block';

export function HttpApiTab({ apiBaseUrl, sdkHref }: { apiBaseUrl: string; sdkHref: string }) {
  const curl = sendEventCurl(apiBaseUrl);
  const openApiUrl = `${apiBaseUrl}/v1/openapi.json`;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card className="min-w-0 self-start">
          <CardHead
            title="Send an event"
            description={<span className="font-mono">POST /v1/events</span>}
            action={
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void copyText(curl, 'Request copied')}
              >
                <Copy aria-hidden="true" />
                Copy
              </Button>
            }
          />
          <CardContent className="flex min-w-0 flex-col gap-3">
            <CodeBlock label="Send an event request" code={curl} />
            <p className="text-[13px] text-muted-foreground">{SEND_EVENT_NOTE}</p>
          </CardContent>
        </Card>
        <Card className="min-w-0 self-start">
          <CardHead
            title="Response"
            description="202 Accepted, 422 when a gateway check fails, or 429 when rate limited"
          />
          <CardContent>
            <JsonView value={SAMPLE_ACCEPTED} label="Example response" />
          </CardContent>
        </Card>
      </div>
      <Card className="min-w-0">
        <CardHead
          title="Other endpoints"
          description="Every call uses the same API keys. Errors are RFC 9457 problem details."
          action={
            <Button variant="outline" size="xs" asChild>
              <a href={openApiUrl} target="_blank" rel="noreferrer">
                <FileJson aria-hidden="true" />
                OpenAPI document
              </a>
            </Button>
          }
        />
        <CardContent>
          <ul className="flex flex-col">
            {OTHER_ENDPOINTS.map((endpoint) => (
              <li
                key={`${endpoint.method} ${endpoint.path}`}
                className="grid grid-cols-[3.5rem_1fr] items-start gap-x-3 gap-y-0.5 border-b py-2.5 last:border-b-0 sm:grid-cols-[3.5rem_minmax(0,18rem)_1fr_auto] sm:items-center"
              >
                <Badge
                  variant={endpoint.method === 'GET' ? 'secondary' : 'outline'}
                  className="justify-center font-mono"
                >
                  {endpoint.method}
                </Badge>
                <code className="break-all font-mono text-[12.5px]">{endpoint.path}</code>
                <span className="col-start-2 text-[13px] text-muted-foreground sm:col-start-auto">
                  {endpoint.description}
                </span>
                <span className="col-start-2 font-mono text-[12px] text-muted-foreground sm:col-start-auto">
                  {endpoint.scope}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[13px] text-muted-foreground">
            The OpenAPI 3.1 document at <code className="font-mono">{openApiUrl}</code> lists every
            operation with its parameters, responses and scope, for client generators and API tools.
            For TypeScript, the{' '}
            <Link
              href={sdkHref}
              className="font-medium text-foreground underline underline-offset-4"
            >
              SDK
            </Link>{' '}
            wraps these calls with typed results and errors.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
