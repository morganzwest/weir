#!/usr/bin/env sh
# Makes a throwaway CA and a server certificate for the demo stub (stub.weir.test, localhost) in
# infra/demo/phase-2/.certs. The engine trusts the CA through NODE_EXTRA_CA_CERTS in
# docker-compose.demo.yml; nothing else does. Re-run to replace them. Needs openssl.
set -eu
# Git Bash on Windows would rewrite the "/CN=..." arguments into file paths.
export MSYS_NO_PATHCONV=1
dir="$(cd "$(dirname "$0")" && pwd)/.certs"
mkdir -p "$dir"
cd "$dir"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Weir demo CA" \
  -keyout ca.key -out ca.crt >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj "/CN=stub.weir.test" \
  -keyout server.key -out server.csr >/dev/null 2>&1
printf 'subjectAltName=DNS:stub.weir.test,DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 \
  -extfile server.ext -out server.crt >/dev/null 2>&1
rm -f server.csr server.ext ca.srl ca.key
# The stub runs as the image's unprivileged user.
chmod 644 server.key server.crt ca.crt
echo "Demo certificates in $dir"
