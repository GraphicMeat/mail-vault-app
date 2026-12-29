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
[eve]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyAgreement
extendedKeyUsage=emailProtection
subjectAltName=email:ann@x.test
subjectKeyIdentifier=hash
[kim]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyAgreement
extendedKeyUsage=emailProtection
subjectAltName=email:kim@x.test
subjectKeyIdentifier=hash
[midcrl]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
crlDistributionPoints=URI:http://lists.x.test/root.crl
[crl]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=emailProtection
subjectAltName=email:ann@x.test
subjectKeyIdentifier=hash
crlDistributionPoints=URI:ldap://lists.x.test/cn=mid,URI:http://lists.x.test/mid.crl
[lists]
database=index.txt
crlnumber=number
default_md=sha256
default_crl_days=36500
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
issue eve mid eve "/CN=Eve Example" ec -pkeyopt ec_paramgen_curve:prime256v1
issue kim mid kim "/CN=Kim Example" ec -pkeyopt ec_paramgen_curve:secp384r1
issue big mid kim "/CN=Big Example" ec -pkeyopt ec_paramgen_curve:secp521r1

for c in brainpoolP256r1 brainpoolP384r1 brainpoolP512r1; do
  issue $c mid kim "/CN=$c Example" ec -pkeyopt ec_paramgen_curve:$c
done
# A company whose issuer is on a curve too.
issue ecmid root ca "/CN=TEST ONLY Curve Issuer" ec -pkeyopt ec_paramgen_curve:brainpoolP384r1
issue under ecmid ann "/CN=Under Example" ec -pkeyopt ec_paramgen_curve:secp521r1
# Lists of withdrawn certificates: "gone" is on its issuer's, "here" is not.
issue listed root midcrl "/CN=TEST ONLY Listed Issuer" rsa:2048
issue here listed crl "/CN=Here Example" rsa:2048
issue gone listed crl "/CN=Gone Example" rsa:2048
(
  cd "$work"; : > index.txt; echo 01 > number
  list() { openssl ca -config ext.cnf -name lists -cert "$1.pem" -keyfile "$1.key" "${@:2}"; }
  list listed -revoke gone.pem
  list listed -gencrl -out mid.crl
  : > index.txt
  list root -gencrl -out root.crl
)
openssl crl -in "$work/mid.crl" -outform DER -out mid.crl
openssl crl -in "$work/root.crl" -outform DER -out root.crl

# Solo is a person, not an issuer, and signed a colleague's certificate anyway.
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/solo.key" -out "$work/solo.pem" -days $days \
  -subj "/CN=Solo Example" -addext "basicConstraints=critical,CA:FALSE"
issue forged solo ann "/CN=Forged Example" rsa:2048

openssl x509 -in "$work/root.pem" -outform DER -out root.der
openssl x509 -in "$work/solo.pem" -outform DER -out solo.der
openssl x509 -in "$work/ann.pem" -out ann.cer
cat "$work/mid.pem" "$work/root.pem" > "$work/chain.pem"
p12() { openssl pkcs12 -export -inkey "$work/$1.key" -in "$work/$1.pem" -certfile "$work/chain.pem" -passout "pass:$2" "${@:4}" -out "$3"; }
p12 bob secret bob.p12
p12 bob secret bob-old.p12 -legacy
p12 ann "" ann.p12
p12 eve secret eve-ec.p12
p12 kim secret kim-ec384.p12
p12 big secret big-ec521.p12
for n in 256 384 512; do p12 brainpoolP${n}r1 secret bp$n.p12; done

printf 'Content-Type: text/html; charset=utf-8\r\n\r\n<p>The code is <b>4242</b></p>\r\n' > "$work/inner"
headers() { printf 'From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: %s\r\nMessage-ID: <%s@x.test>\r\n' "$1" "$1"; }
mail() { headers "$1"; sed 's/\r$//; s/$/\r/'; }
enc() { openssl cms -encrypt -in "$1" "${@:2}" "$work/bob.pem"; }
enc "$work/inner" -aes-256-cbc -stream | mail enc-cbc > enc-cbc.eml
enc "$work/inner" -des3 -recip "$work/ann.pem" | mail enc-3des > enc-3des.eml
enc "$work/inner" -aes-128-gcm | mail enc-gcm > enc-gcm.eml
openssl cms -encrypt -in "$work/inner" -aes-256-cbc -recip "$work/bob.pem" -keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256 -keyid | mail enc-oaep > enc-oaep.eml
enc_ec() { openssl cms -encrypt -in "$work/inner" -recip "$work/$1.pem" "${@:2}"; }
enc_ec eve -aes-256-cbc | mail enc-ec > enc-ec.eml
enc_ec eve -aes-128-cbc -keyopt ecdh_kdf_md:sha256 -keyid | mail enc-ec-sha256 > enc-ec-sha256.eml
enc_ec kim -aes-256-gcm -keyopt ecdh_kdf_md:sha384 | mail enc-ec384 > enc-ec384.eml
enc_ec big -aes-256-cbc -keyopt ecdh_kdf_md:sha512 | mail enc-ec521 > enc-ec521.eml
for n in 256 384 512; do enc_ec brainpoolP${n}r1 -aes-256-cbc -keyopt ecdh_kdf_md:sha256 | mail enc-bp$n > enc-bp$n.eml; done
sign() { openssl cms -sign -in "$work/inner" -signer "$work/$1.pem" -inkey "$work/$1.key" -certfile "$work/mid.pem" "${@:2}"; }
sign ann -md sha256 | mail signed > signed.eml
sign ann -md sha512 -nodetach -stream | mail signed-opaque > signed-opaque.eml
sign eve -md sha256 | mail signed-ec > signed-ec.eml
sign kim -md sha384 | mail signed-ec384 > signed-ec384.eml
sign big -md sha512 | mail signed-ec521 > signed-ec521.eml
sign brainpoolP256r1 -md sha256 | mail signed-bp256 > signed-bp256.eml
sign brainpoolP512r1 -md sha512 | mail signed-bp512 > signed-bp512.eml
sign_by() { openssl cms -sign -in "$work/inner" -signer "$work/$1.pem" -inkey "$work/$1.key" -certfile "$work/$2.pem" -md sha256; }
sign_by under ecmid | mail signed-under-curve > signed-under-curve.eml
sign_by here listed | mail signed-listed > signed-listed.eml
sign_by gone listed | mail signed-withdrawn > signed-withdrawn.eml
sign ann -md sha256 -keyopt rsa_padding_mode:pss -keyopt rsa_pss_saltlen:digest | mail signed-pss > signed-pss.eml
sign ann -md sha256 -keyopt rsa_padding_mode:pss -keyopt rsa_pss_saltlen:max | mail signed-pss-salt > signed-pss-salt.eml
sign ann -md sha1 | mail signed-sha1 > signed-sha1.eml
sign bob -md sha256 | mail signed-by-other > signed-by-other.eml
openssl cms -sign -in "$work/inner" -signer "$work/forged.pem" -inkey "$work/forged.key" -certfile "$work/solo.pem" -md sha256 | mail signed-by-solo > signed-by-solo.eml
sign ann -md sha256 > "$work/signed-inner"
enc "$work/signed-inner" -aes-256-cbc | mail signed-enc > signed-enc.eml
chmod 644 ./*.p12
