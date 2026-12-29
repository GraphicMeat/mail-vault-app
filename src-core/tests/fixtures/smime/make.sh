#!/usr/bin/env bash
# Makes every file in this folder with OpenSSL 3: TEST ONLY keys and mail, valid for 100 years.
#   bash src-core/tests/fixtures/smime/make.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
days=36500

cat > "$work/ext.cnf" <<'CNF'
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[bob]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=emailProtection
subjectAltName=email:bob@x.test,email:robert@x.test
subjectKeyIdentifier=hash
[ann]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=emailProtection
subjectAltName=email:ann@x.test
subjectKeyIdentifier=hash
CNF
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/root.key" -out "$work/root.pem" -days $days \
  -subj "/CN=TEST ONLY Mail Root" -addext "keyUsage=critical,keyCertSign,cRLSign"
issue() { # name, issuer, extensions, subject, key options...
  local name=$1 issuer=$2 ext=$3 subject=$4; shift 4
  openssl req -newkey "$@" -nodes -keyout "$work/$name.key" -out "$work/$name.csr" -subj "$subject"
  openssl x509 -req -in "$work/$name.csr" -CA "$work/$issuer.pem" -CAkey "$work/$issuer.key" -CAcreateserial \
    -days $days -extfile "$work/ext.cnf" -extensions "$ext" -out "$work/$name.pem"
}
issue mid root ca "/CN=TEST ONLY Mail Issuer" rsa:2048
issue bob mid bob "/CN=Bob Example" rsa:2048
issue ann mid ann "/CN=Ann Example" rsa:2048
issue eve mid ann "/CN=Eve Example" ec -pkeyopt ec_paramgen_curve:prime256v1

openssl x509 -in "$work/root.pem" -outform DER -out root.der
openssl x509 -in "$work/ann.pem" -out ann.cer
cat "$work/mid.pem" "$work/root.pem" > "$work/chain.pem"
p12() { openssl pkcs12 -export -inkey "$work/$1.key" -in "$work/$1.pem" -certfile "$work/chain.pem" -passout "pass:$2" "${@:4}" -out "$3"; }
p12 bob secret bob.p12
p12 bob secret bob-old.p12 -legacy
p12 ann "" ann.p12
p12 eve secret eve-ec.p12

printf 'Content-Type: text/html; charset=utf-8\r\n\r\n<p>The code is <b>4242</b></p>\r\n' > "$work/inner"
headers() { printf 'From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: %s\r\nMessage-ID: <%s@x.test>\r\n' "$1" "$1"; }
mail() { headers "$1"; sed 's/\r$//; s/$/\r/'; }
enc() { openssl cms -encrypt -in "$1" "${@:2}" "$work/bob.pem"; }
enc "$work/inner" -aes-256-cbc -stream | mail enc-cbc > enc-cbc.eml
enc "$work/inner" -des3 -recip "$work/ann.pem" | mail enc-3des > enc-3des.eml
enc "$work/inner" -aes-128-gcm | mail enc-gcm > enc-gcm.eml
openssl cms -encrypt -in "$work/inner" -aes-256-cbc -recip "$work/bob.pem" -keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256 -keyid | mail enc-oaep > enc-oaep.eml
sign() { openssl cms -sign -in "$work/inner" -signer "$work/$1.pem" -inkey "$work/$1.key" -certfile "$work/mid.pem" "${@:2}"; }
sign ann -md sha256 | mail signed > signed.eml
sign ann -md sha512 -nodetach -stream | mail signed-opaque > signed-opaque.eml
sign eve -md sha256 | mail signed-ec > signed-ec.eml
sign ann -md sha256 -keyopt rsa_padding_mode:pss -keyopt rsa_pss_saltlen:digest | mail signed-pss > signed-pss.eml
sign ann -md sha256 -keyopt rsa_padding_mode:pss -keyopt rsa_pss_saltlen:max | mail signed-pss-salt > signed-pss-salt.eml
sign ann -md sha1 | mail signed-sha1 > signed-sha1.eml
sign bob -md sha256 | mail signed-by-other > signed-by-other.eml
sign ann -md sha256 > "$work/signed-inner"
enc "$work/signed-inner" -aes-256-cbc | mail signed-enc > signed-enc.eml
chmod 644 ./*.p12
