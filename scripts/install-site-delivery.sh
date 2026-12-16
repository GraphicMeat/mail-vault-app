#!/bin/bash
# Called over SSH only after the new API passes health checks.
set -euo pipefail
config=/etc/caddy/Caddyfile
snippet=/etc/caddy/mailvault-delivery.caddy
next=$(mktemp)
cat > "$next" <<'CADDY'
@mv_delivery {
    method GET HEAD
    path / */ *.html
    file /b/site-test.json
}
reverse_proxy @mv_delivery 127.0.0.1:3001 {
    header_up X-MailVault-Page 1
    header_up X-Real-IP {remote}
    lb_try_duration 4s
    @static_page status 204
    handle_response @static_page {
        file_server
    }
}
CADDY
if grep -qF "import $snippet" "$config" && cmp -s "$next" "$snippet"; then
    rm -f "$next"
    exit 0
fi
backup=$(mktemp -d /etc/caddy/mv-delivery.XXXXXX)
cp -p "$config" "$backup/Caddyfile"
if [ -f "$snippet" ]; then cp -p "$snippet" "$backup/previous"; fi
rollback() {
    cp -p "$backup/Caddyfile" "$config"
    if [ -f "$backup/previous" ]; then cp -p "$backup/previous" "$snippet"; else rm -f "$snippet"; fi
    systemctl reload caddy
}
trap rollback ERR
install -m 644 "$next" "$snippet"
if ! grep -qF "import $snippet" "$config"; then
    awk '
      { print }
      /^        root \* \/var\/www\/mailvaultapp$/ { site=1 }
      site && /^        try_files / { print "        import /etc/caddy/mailvault-delivery.caddy"; site=0; found++ }
      END { if(found!=1) exit 1 }
    ' "$config" > "$backup/new"
    install -m 644 "$backup/new" "$config"
fi
caddy validate --config "$config" --adapter caddyfile
systemctl reload caddy
rm -f "$next"
