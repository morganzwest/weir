// A real SAML 2.0 identity provider for integration tests (T7.3, ADR 0003): Keycloak in
// Testcontainers, standing in for Microsoft Entra ID. `addRealm` registers one service provider
// (our per-organisation entity ID and ACS URL) with users; `signIn` drives the IdP's login form the
// way a browser would and returns the HTTP-POST binding form it answers with.
//
// The same IdP runs for manual checks from infra/compose/docker-compose.sso-test.yml.

import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

export const KEYCLOAK_IMAGE = 'quay.io/keycloak/keycloak:26.4';
const PORT = 8080;

export interface SamlIdpUser {
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  password: string;
}

export interface SamlIdpRealm {
  /** Federation metadata XML (signing certificate, redirect sign-in URL). */
  metadataXml: string;
  metadataUrl: string;
  entityId: string;
}

export interface SamlPostForm {
  action: string;
  SAMLResponse: string;
  RelayState: string;
}

export interface TestSamlIdp {
  baseUrl: string;
  addRealm(input: {
    realm: string;
    spEntityId: string;
    acsUrl: string;
    users: SamlIdpUser[];
  }): Promise<SamlIdpRealm>;
  /** Follows `authorizeUrl`, submits the login form and returns the SAML POST form. */
  signIn(authorizeUrl: string, username: string, password: string): Promise<SamlPostForm>;
  stop(): Promise<void>;
}

const decode = (value: string) =>
  value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x3D;', '=')
    .replaceAll('&#61;', '=')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');

/** A minimal cookie jar for one browser-like session against the IdP. */
class Browser {
  private readonly cookies = new Map<string, string>();

  private remember(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const index = pair?.indexOf('=') ?? -1;
      if (pair && index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async request(url: string, init: RequestInit = {}): Promise<{ url: string; body: string }> {
    let current = url;
    let options: RequestInit = init;
    for (let hop = 0; hop < 10; hop += 1) {
      const response = await fetch(current, {
        ...options,
        redirect: 'manual',
        headers: { ...(options.headers ?? {}), cookie: this.cookieHeader() },
      });
      this.remember(response);
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        current = new URL(location, current).toString();
        options = {};
        continue;
      }
      return { url: current, body: await response.text() };
    }
    throw new Error('Too many redirects from the test IdP.');
  }
}

function hiddenInput(html: string, name: string): string {
  const match = new RegExp(`name="${name}"\\s+value="([^"]*)"`).exec(html);
  return match ? decode(match[1] as string) : '';
}

export async function startSamlIdp(): Promise<TestSamlIdp> {
  const container: StartedTestContainer = await new GenericContainer(KEYCLOAK_IMAGE)
    .withCommand(['start-dev'])
    .withEnvironment({
      KC_BOOTSTRAP_ADMIN_USERNAME: 'admin',
      KC_BOOTSTRAP_ADMIN_PASSWORD: 'admin',
      KC_HEALTH_ENABLED: 'true',
    })
    .withExposedPorts(PORT)
    .withWaitStrategy(Wait.forHttp('/realms/master', PORT).forStatusCode(200))
    .withStartupTimeout(180_000)
    .start();
  const baseUrl = `http://${container.getHost()}:${container.getMappedPort(PORT)}`;

  async function adminToken(): Promise<string> {
    const response = await fetch(`${baseUrl}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: 'admin',
        password: 'admin',
      }),
    });
    if (!response.ok) throw new Error(`Keycloak admin token: ${response.status}`);
    return ((await response.json()) as { access_token: string }).access_token;
  }

  const mapper = (name: string, attribute: string) => ({
    name,
    protocol: 'saml',
    protocolMapper: 'saml-user-property-mapper',
    config: {
      'user.attribute': attribute,
      'attribute.name': attribute,
      'attribute.nameformat': 'Basic',
    },
  });

  return {
    baseUrl,
    async addRealm({ realm, spEntityId, acsUrl, users }) {
      const token = await adminToken();
      const response = await fetch(`${baseUrl}/admin/realms`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          realm,
          enabled: true,
          sslRequired: 'none',
          users: users.map((u) => ({
            username: u.username,
            email: u.email,
            firstName: u.firstName,
            lastName: u.lastName,
            enabled: true,
            emailVerified: true,
            credentials: [{ type: 'password', value: u.password, temporary: false }],
          })),
          clients: [
            {
              clientId: spEntityId,
              protocol: 'saml',
              enabled: true,
              redirectUris: [acsUrl],
              attributes: {
                'saml.assertion.signature': 'true',
                'saml.server.signature': 'true',
                'saml.client.signature': 'false',
                'saml.authnstatement': 'true',
                'saml.signature.algorithm': 'RSA_SHA256',
                saml_name_id_format: 'email',
                saml_force_name_id_format: 'true',
                saml_assertion_consumer_url_post: acsUrl,
              },
              protocolMappers: [
                mapper('email', 'email'),
                mapper('firstName', 'firstName'),
                mapper('lastName', 'lastName'),
              ],
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new Error(`Keycloak realm: ${response.status} ${await response.text()}`);
      }
      const metadataUrl = `${baseUrl}/realms/${realm}/protocol/saml/descriptor`;
      const metadataXml = await (await fetch(metadataUrl)).text();
      return { metadataXml, metadataUrl, entityId: `${baseUrl}/realms/${realm}` };
    },
    async signIn(authorizeUrl, username, password) {
      const browser = new Browser();
      const login = await browser.request(authorizeUrl);
      const action = /id="kc-form-login"[^>]*action="([^"]+)"/.exec(login.body)?.[1];
      if (!action) throw new Error('The test IdP did not show its login form.');
      const posted = await browser.request(decode(action), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password, credentialId: '' }).toString(),
      });
      const formAction = /<form[^>]*action="([^"]+)"/.exec(posted.body)?.[1] ?? '';
      const SAMLResponse = hiddenInput(posted.body, 'SAMLResponse');
      if (!SAMLResponse) throw new Error('The test IdP did not answer with a SAML response.');
      return {
        action: decode(formAction),
        SAMLResponse,
        RelayState: hiddenInput(posted.body, 'RelayState'),
      };
    },
    stop: async () => {
      await container.stop();
    },
  };
}
