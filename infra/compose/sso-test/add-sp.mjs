// Registers a local console organisation as a SAML service provider in the test Keycloak
// (docker-compose.sso-test.yml): realm "acme" with users ada@acme.test and bob@acme.test, password
// Idp-password-1. Test-only (T7.3, D-158).
//
//   node infra/compose/sso-test/add-sp.mjs org_01... [http://localhost:3000]

const [orgId, consoleUrl = 'http://localhost:3000'] = process.argv.slice(2);
if (!orgId?.startsWith('org_')) {
  process.stderr.write('Usage: node add-sp.mjs <orgId> [consoleUrl]\n');
  process.exit(1);
}
const idp = 'http://localhost:8089';
const entityId = `${consoleUrl.replace(/\/+$/, '')}/sso/saml/${orgId}`;
const acsUrl = `${entityId}/acs`;

const tokenResponse = await fetch(`${idp}/realms/master/protocol/openid-connect/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: 'admin',
    password: 'admin',
  }),
});
const { access_token: token } = await tokenResponse.json();
const mapper = (name) => ({
  name,
  protocol: 'saml',
  protocolMapper: 'saml-user-property-mapper',
  config: { 'user.attribute': name, 'attribute.name': name, 'attribute.nameformat': 'Basic' },
});
const user = (username, firstName, lastName) => ({
  username,
  email: `${username}@acme.test`,
  firstName,
  lastName,
  enabled: true,
  emailVerified: true,
  credentials: [{ type: 'password', value: 'Idp-password-1', temporary: false }],
});
const response = await fetch(`${idp}/admin/realms`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    realm: 'acme',
    enabled: true,
    sslRequired: 'none',
    users: [user('ada', 'Ada', 'Lovelace'), user('bob', 'Bob', 'Builder')],
    clients: [
      {
        clientId: entityId,
        protocol: 'saml',
        enabled: true,
        redirectUris: [acsUrl],
        attributes: {
          'saml.assertion.signature': 'true',
          'saml.server.signature': 'true',
          'saml.client.signature': 'false',
          'saml.signature.algorithm': 'RSA_SHA256',
          saml_name_id_format: 'email',
          saml_force_name_id_format: 'true',
          saml_assertion_consumer_url_post: acsUrl,
        },
        protocolMappers: [mapper('email'), mapper('firstName'), mapper('lastName')],
      },
    ],
  }),
});
if (!response.ok) {
  process.stderr.write(`Keycloak answered ${response.status}: ${await response.text()}\n`);
  process.exit(1);
}
process.stdout.write(`Realm "acme" ready. Metadata: ${idp}/realms/acme/protocol/saml/descriptor\n`);
