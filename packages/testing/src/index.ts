// Test helpers: Testcontainers Postgres, a fake clock and scripted fake model providers. Import only from test files
// (.dependency-cruiser.cjs `testing-only-in-tests`).

export type { FakeClock } from './fake-clock';
export { createFakeClock } from './fake-clock';
export {
  createFakeGraph,
  type FakeGraph,
  type FakeGraphCall,
  type FakeGraphOptions,
} from './fake-graph';
export {
  type FakeAdapterCall,
  type FakeCompletion,
  failingReply,
  jsonReply,
  type ScriptedProviders,
  type ScriptedProvidersOptions,
  scriptedProviders,
  textReply,
  toolCallReply,
} from './fake-providers';
export { createTestPasskey, type TestPasskey } from './passkey';
export {
  PMS_MCP_TOOLS,
  type PmsMcpCall,
  type PmsMcpOAuthControl,
  type PmsMcpStub,
  type PmsMcpStubOAuthOptions,
  type PmsMcpStubOptions,
  startPmsMcpStub,
} from './pms-mcp-stub';
export type { PsqlRole, StartPostgresOptions, TestPostgres } from './postgres';
export { startPostgres } from './postgres';
export {
  KEYCLOAK_IMAGE,
  type SamlIdpRealm,
  type SamlIdpUser,
  type SamlPostForm,
  startSamlIdp,
  type TestSamlIdp,
} from './saml-idp';
export { base32Decode, totpCode } from './totp';
