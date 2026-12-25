/** The shape of content/api/examples.ts. */
export interface ApiExamples {
  /** The tiles beside the API reference's introduction: label and value, such as "Base URL". */
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly operations: Readonly<Record<string, OperationExample>>;
}

interface OperationExample {
  /** A complete curl command against https://api.your-domain.example. */
  readonly curl: string;
  /** The same call with the TypeScript SDK (@weirlabs/sdk), when the SDK has it. */
  readonly typescript?: string;
  /** The success response: its status line ("202 Accepted") and its JSON body. */
  readonly response: { readonly status: string; readonly body: string };
  /** Optional extra paragraphs (markdown: `code`, **bold**, [links](/docs/…)) after the API's own description. */
  readonly notes?: string;
}
