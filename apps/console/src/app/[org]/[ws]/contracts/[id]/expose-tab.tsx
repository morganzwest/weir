'use client';

// MCP and API tab (prototype agents-pages §5, SPEC FR-33, FR-41, D-119): the tool the workspace
// MCP server lists, the HTTP call, and where each provider adapter puts the same schema. Every
// view is generated from the one JSON Schema, so the contract cannot drift between vendors.

import { type ContractDetail, contractCurlExample, contractMcpTool } from '@weir/schemas';
import { Badge, Button, Card, CardContent, JsonView } from '@weir/ui';
import { Copy } from 'lucide-react';
import { CardHead } from '../_components/card-head';
import { copyText } from './copy';
import { readableSchema } from './schema-order';

/** FR-41 providers and where their adapter places the contract's schema. */
const NATIVE_TOOLS = [
  { provider: 'Anthropic', path: 'tools[].input_schema' },
  { provider: 'OpenAI', path: 'tools[].function.parameters' },
  { provider: 'Google', path: 'functionDeclarations[].parameters' },
  { provider: 'Mistral', path: 'tools[].function.parameters' },
  { provider: 'Azure OpenAI', path: 'tools[].function.parameters' },
] as const;

export function ExposeTab({
  contract,
  apiBaseUrl,
}: {
  contract: ContractDetail;
  apiBaseUrl: string;
}) {
  const tool = contractMcpTool({
    name: contract.name,
    title: contract.title,
    description: contract.description,
    jsonSchema: readableSchema(contract.current.jsonSchema),
    risk: contract.risk,
  });
  const curl = contractCurlExample(apiBaseUrl, contract.name, contract.current.fields);
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Card className="min-w-0 self-start">
        <CardHead
          title="MCP tool"
          description="Listed by the workspace MCP server for any MCP client"
          action={
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void copyText(JSON.stringify(tool, null, 2), 'Tool definition copied')}
            >
              <Copy aria-hidden="true" />
              Copy
            </Button>
          }
        />
        <CardContent>
          <JsonView value={tool} label="MCP tool definition" />
        </CardContent>
      </Card>
      <div className="flex min-w-0 flex-col gap-4">
        <Card className="min-w-0">
          <CardHead
            title="HTTP API"
            description="Same contract, same gateway, same ledger"
            action={
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void copyText(curl, 'Command copied')}
              >
                <Copy aria-hidden="true" />
                Copy
              </Button>
            }
          />
          <CardContent>
            <section
              aria-label="HTTP API example"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
              tabIndex={0}
              className="overflow-auto rounded-lg bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <pre className="w-fit min-w-full whitespace-pre px-3.5 py-3 font-mono text-[12.5px] leading-[1.6]">
                {curl}
              </pre>
            </section>
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHead
            title="Native function calling"
            description="How adapters present it to each provider"
          />
          <CardContent>
            <ul className="flex flex-col">
              {NATIVE_TOOLS.map((row) => (
                <li
                  key={row.provider}
                  className="flex flex-wrap items-center gap-2 border-b py-2 last:border-b-0"
                >
                  <Badge variant="outline">{row.provider}</Badge>
                  <span className="font-mono text-xs">{row.path}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-muted-foreground text-xs">
              Generated from the one schema above, so the contract never drifts between vendors.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
