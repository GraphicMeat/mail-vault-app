#!/usr/bin/env bash
# mailvault-standup: the root half of the mailvaultapp.com deploy.
#
# The deploy workflow (.github/workflows/deploy-website.yml) logs in as the
# unprivileged user deploy-mv. That user owns the web root and a staging
# directory, and may run exactly the subcommands below through sudo. Nothing
# the workflow uploads is ever executed or sourced as root: this script is the
# only code that runs with root rights, and it is installed by hand.
#
# Install or update on the box (as root), after every change to this file:
#   scp deploy/mailvault-standup.sh hetzner-root:/usr/local/sbin/mailvault-standup
#   ssh hetzner-root 'chown root:root /usr/local/sbin/mailvault-standup && chmod 700 /usr/local/sbin/mailvault-standup'
# root:root 0700 matters: deploy-mv may RUN it through sudo but must never edit it.
# `prepare` fails the deploy early when the installed copy differs from the repo's.
#
# One-time box setup (as root):
#   useradd -m -s /bin/bash deploy-mv     # key in ~deploy-mv/.ssh/authorized_keys
#   install -d -o deploy-mv -g deploy-mv -m 750 /srv/mailvault-src /srv/mailvault-src/api
#   install -d -o deploy-mv -g deploy-mv -m 755 /var/lib/mailvault-deploy /var/lib/mailvault-demo
#   /etc/sudoers.d/deploy-mv, one line per subcommand, no wildcards:
#     deploy-mv ALL=(root) NOPASSWD: /usr/local/sbin/mailvault-standup prepare
#     (same for deploy, probe-get, probe-clear, probe-poison)
set -euo pipefail

SRC=/srv/mailvault-src
API_DIR=/opt/mailvault-api
ENV_DIR=/etc/mailvault-api
APP_USER=mailvault
DEPLOY_USER=deploy-mv
HEAL_EMAIL=heal-probe-c4d1@example.com
POISON=cus_000healprobe000
TABLE=mailvault_website.billing_customers

[[ $EUID -eq 0 ]] || { echo "run through sudo" >&2; exit 1; }

# Root never opens a path under $SRC itself: deploy-mv owns that tree and could
# swap any name in it for a symlink to a root-only file. Everything staged is
# read with deploy-mv's own rights (as_deploy), so a swapped link reaches only
# what deploy-mv could already read.
as_deploy() { runuser -u "$DEPLOY_USER" -- "$@"; }

# Secrets arrive in a file deploy-mv writes. It is filtered line by line and
# never sourced: a `source` of a deploy-user-writable file is code execution as root.
install_secrets() {
    local in="$SRC/.deploy-env" raw out
    raw=$(mktemp); out=$(mktemp)
    as_deploy cat "$in" > "$raw" || { rm -f "$raw" "$out"; echo "!! $in missing: the workflow uploads it before calling deploy" >&2; exit 1; }
    {
        echo "# CI-managed: overwritten by GitHub Actions on every deploy"
        echo "# DO NOT edit by hand"
        while IFS= read -r line; do
            [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || continue
            case "${BASH_REMATCH[1]}" in
                CORS_ORIGIN|IP_SALT|ADMIN_KEY|METRICS_TOKEN|ANALYTICS_API_KEY|\
                GRAPHICMEAT_ANALYTICS_URL|GRAPHICMEAT_ANALYTICS_KEY|MEATLYTICS_VERSION|\
                GRAPHICMEAT_PARTNER_URL|GRAPHICMEAT_PARTNER_KEY|STRIPE_SECRET_KEY|\
                STRIPE_WEBHOOK_SECRET|STRIPE_PRICE_MONTHLY_EUR|STRIPE_PRICE_YEARLY_EUR|\
                STRIPE_PRICE_MONTHLY_STANDARD_EUR|STRIPE_PRICE_YEARLY_STANDARD_EUR|\
                EARLY_BIRD_EXCLUDE_CUSTOMERS)
                    printf '%s\n' "$line" ;;
            esac
        done < "$raw"
    } > "$out"
    rm -f "$raw"
    grep -q '^STRIPE_SECRET_KEY=.' "$out" || { rm -f "$out"; echo "!! staged env has no STRIPE_SECRET_KEY: refusing to replace secrets.env" >&2; exit 1; }
    install -m 640 -o root -g "$APP_USER" "$out" "$ENV_DIR/secrets.env"
    rm -f "$out"
    as_deploy rm -f "$in"
    echo "==> secrets.env installed"
}

# Copy the staged API into place without root touching either side: deploy-mv
# reads the staging tree, the app user unpacks it into a private directory and
# then syncs it over its own code. A hostile staging tree can therefore do no
# more than the app user can, and never makes root read or write for it.
sync_api() {
    local incoming="$API_DIR.incoming"
    rm -rf -- "$incoming"
    install -d -o "$APP_USER" -g "$APP_USER" -m 700 "$incoming"
    as_deploy tar -C "$SRC/api" -cf - . | runuser -u "$APP_USER" -- tar -C "$incoming" -xf - --no-same-owner --no-same-permissions
    runuser -u "$APP_USER" -- test -f "$incoming/server.js" -a -f "$incoming/package-lock.json" \
        || { rm -rf -- "$incoming"; echo "!! $SRC/api is not a staged API" >&2; exit 1; }
    runuser -u "$APP_USER" -- rsync -r --times --delete --no-links --chmod=D755,F644 \
        --exclude='__tests__/' --exclude='node_modules/' --exclude='.npm/' --exclude='.env*' \
        --exclude='data.db' --exclude='data.db-shm' --exclude='data.db-wal' \
        --exclude='analytics.db' --exclude='analytics.db-shm' --exclude='analytics.db-wal' \
        --exclude='analytics.db.payments.key' \
        "$incoming/" "$API_DIR/"
    rm -rf -- "$incoming"
    echo "==> API synced to $API_DIR"
}

restart_api() {
    # NOT as root: one poisoned dependency's install script would get a root shell.
    runuser -u "$APP_USER" -- bash -c "cd '$API_DIR' && HOME='$API_DIR' npm ci --omit=dev"
    systemctl restart mailvault-api
    local ok=""
    for _ in $(seq 1 10); do
        if curl -sS -f --max-time 10 http://127.0.0.1:3001/api/health >/dev/null 2>&1; then ok=1; break; fi
        sleep 1
    done
    systemctl is-active mailvault-api
    [[ -n "$ok" ]] || { echo "!! API did not answer on :3001" >&2; journalctl -u mailvault-api -n 40 --no-pager >&2; exit 1; }
    curl -sS -f --max-time 10 http://127.0.0.1:3001/api/health | head -1
    echo
}

# The four Caddy blocks below are idempotent and were workflow steps that ran
# as root over SSH. They are kept word for word (tests/unit/websiteRelease.test.js
# reads them from this file), each in its own shell so an early `exit 0` or an
# ERR trap stays local.

caddy_gm_routes() { bash -s <<'SCRIPT'
# --- step: Ensure Caddy routes meatlytics paths to the API
set -e
CF=/etc/caddy/Caddyfile
# Idempotent: the mailvaultapp block only proxies /api/*; meatlytics
# paths must reach the Node app too, ahead of the static catch-all.
# /gm/* (not enumerated subpaths) so new assets like /gm/world.svg
# don't fall through to the static index.html catch-all.
grep -qF '@gm path /gm.js /gm-overlay.js /gm/*' "$CF" && exit 0
cp "$CF" "$CF.bak-$(date +%Y%m%d-%H%M%S)"
awk '
  /^[[:space:]]*@gm path / {
    print "    @gm path /gm.js /gm-overlay.js /gm/* /_analytics /_analytics/*"
    matched=1
    next
  }
  /handle \/api\/\* \{/ && !matched && !done {
    print "    @gm path /gm.js /gm-overlay.js /gm/* /_analytics /_analytics/*"
    print "    handle @gm {"
    print "        reverse_proxy 127.0.0.1:3001 {"
    print "            header_up X-Real-IP {remote}"
    print "        }"
    print "    }"
    done=1
  }
  { print }' "$CF" > "$CF.new"
caddy validate --config "$CF.new" --adapter caddyfile
install -m 644 "$CF.new" "$CF"
rm -f "$CF.new"
systemctl reload caddy
SCRIPT
}

caddy_cache_policy() { bash -s <<'SCRIPT'
# --- step: Ensure Caddy serves immutable demo assets and fresh HTML
set -e
CF=/etc/caddy/Caddyfile
grep -qF '# mailvault-demo-cache-policy' "$CF" || {
  cp "$CF" "$CF.bak-$(date +%Y%m%d-%H%M%S)"
  awk '
    /handle \/api\/\* \{/ && !done {
      print "    # mailvault-demo-cache-policy"
      print "    @demo_assets path /demo/assets/*"
      print "    header @demo_assets Cache-Control \"public, max-age=604800, immutable\""
      print "    @demo_html path /demo /demo/ /demo/index.html /"
      print "    header @demo_html Cache-Control \"no-cache\""
      print "    @site_html path_regexp html \\.html$"
      print "    header @site_html Cache-Control \"no-cache\""
      print "    @locale_roots path /de /de/ /fr /fr/ /es /es/ /it /it/ /ja /ja/ /ko /ko/ /zh /zh/ /pt-br /pt-br/"
      print "    header @locale_roots Cache-Control \"no-cache\""
      print "    encode zstd gzip"
      done=1
    }
    { print }' "$CF" > "$CF.new"
  caddy validate --config "$CF.new" --adapter caddyfile
  install -m 644 "$CF.new" "$CF"
  rm -f "$CF.new"
  systemctl reload caddy
}
SCRIPT
}

caddy_404() { bash -s <<'SCRIPT'
# --- step: Ensure Caddy returns 404 for missing pages
set -e
CF=/etc/caddy/Caddyfile
SNIP=/etc/caddy/mailvault-404.caddy
NEW=$(mktemp)
# Missing pages used to fall back to the homepage with 200: a soft 404
# on every mistyped URL. Try the file, the folder's index and the
# extensionless .html, then let a real 404 reach handle_errors.
cat > "$NEW" <<'CADDY'
# Merged into the comparison guide on 2026-12-13, all languages.
@mergedPost path_regexp merged ^(/(?:de|fr|es|it|ja|ko|zh|pt-br))?/blog/mailstore-alternatives-for-email-archiving(?:\.html)?$
redir @mergedPost {re.merged.1}/guides/mailstore-alternatives-compared.html permanent
handle_errors 404 {
    # The error route skips the site's header block: repeat it.
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options nosniff
        Referrer-Policy no-referrer
        -Server
    }
    root * /var/www/mailvaultapp
    @locale path_regexp locale ^/(de|fr|es|it|ja|ko|zh|pt-br)/
    handle @locale {
        rewrite * /{re.locale.1}/404.html
        file_server
    }
    handle {
        rewrite * /404.html
        file_server
    }
}
CADDY
if grep -qF "import $SNIP" "$CF" && cmp -s "$NEW" "$SNIP"; then rm -f "$NEW"; exit 0; fi
STAMP=$(date +%Y%m%d-%H%M%S)
cp "$CF" "$CF.bak-$STAMP"
if [ -f "$SNIP" ]; then cp "$SNIP" "$SNIP.bak-$STAMP"; fi
trap 'cp "$CF.bak-$STAMP" "$CF"; if [ -f "$SNIP.bak-$STAMP" ]; then cp "$SNIP.bak-$STAMP" "$SNIP"; else rm -f "$SNIP"; fi; rm -f "$CF.new" "$NEW"' ERR
install -m 644 "$NEW" "$SNIP"
if grep -qF "import $SNIP" "$CF"; then
  cp "$CF" "$CF.new"
else
  awk '
    index($0, "try_files {path} {path}.html {path}/ /index.html") && !t { sub(/try_files .*/, "try_files {path} {path}.html {path}/"); t=1 }
    /handle \/api\/\* \{/ && !done { print "    import /etc/caddy/mailvault-404.caddy"; done=1 }
    { print }
    END { if (!t || !done) exit 1 }' "$CF" > "$CF.new"
fi
caddy validate --config "$CF.new" --adapter caddyfile
install -m 644 "$CF.new" "$CF"
rm -f "$CF.new" "$NEW"
systemctl reload caddy
# --- end step
SCRIPT
}

# Called only after the new API passes its health check.
site_delivery() { bash -s <<'SCRIPT'
# --- step: Route eligible MailVault pages to the server experiment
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
SCRIPT
}

sql() { mysql -N -e "$1"; }

case "${1:-}" in
    prepare)
        # The workflow stages the repo's copy of this file; a difference means
        # the box runs an older root script than the commit expects.
        if ! as_deploy cat "$SRC/mailvault-standup.sh" | cmp -s - "$0"; then
            echo "!! /usr/local/sbin/mailvault-standup differs from deploy/mailvault-standup.sh in this commit." >&2
            echo "   Install it as root first (see the header of that file), then re-run the deploy." >&2
            exit 1
        fi
        echo "standup script matches the repo"
        # deploy-mv rsyncs the static site itself. Anything root left behind
        # (a clips upload, an old root deploy) would make that rsync fail.
        chown -hR deploy-mv:deploy-mv /var/www/mailvaultapp /var/lib/mailvault-demo ;;
    deploy)
        install_secrets
        sync_api
        caddy_gm_routes
        caddy_cache_policy
        caddy_404
        restart_api
        site_delivery
        echo "DONE" ;;
    probe-get)    sql "SELECT stripe_customer_id FROM $TABLE WHERE email='$HEAL_EMAIL'" ;;
    probe-clear)  sql "DELETE FROM $TABLE WHERE email='$HEAL_EMAIL'" ;;
    probe-poison) sql "DELETE FROM $TABLE WHERE email='$HEAL_EMAIL'"
                  sql "INSERT INTO $TABLE (email, stripe_customer_id) VALUES ('$HEAL_EMAIL', '$POISON')" ;;
    *) echo "usage: $0 prepare|deploy|probe-get|probe-clear|probe-poison" >&2; exit 2 ;;
esac
