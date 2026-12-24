// `@weir/auth/password`: Better Auth's default password hasher (scrypt), the one
// `context.password.hash` uses, for provisioning outside the auth routes (`pnpm db:seed`, D-111),
// so sign-in verifies the stored hash. A subpath of its own, like `./authz`, so core can use it
// without importing the Better Auth configuration. `symmetricEncrypt` seals two-factor secrets as
// the two-factor plugin does, for the seed's sample members (D-200).
export { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
