#!/usr/bin/env bash
set -euo pipefail
set +x
: "${PROJECT:?Set PROJECT}"
gc() { gcloud "$@" --project="$PROJECT" --quiet; }
if [[ ${1:-} == off ]]; then
  gc run services update sarm --region=us-central1 --remove-secrets=DISCORD_WEBHOOK_URL
  exit
fi
read -rsp "Discord webhook URL (hidden): " hook
echo
[[ $hook =~ ^https://discord\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]+$ ]] || { echo 'Invalid URL'; exit 1; }
gc secrets describe sarm-discord >/dev/null 2>&1 ||
  gc secrets create sarm-discord --replication-policy=automatic
printf %s "$hook" | gc secrets versions add sarm-discord --data-file=-
unset hook
gc secrets add-iam-policy-binding sarm-discord \
  --member="serviceAccount:sarm-control@$PROJECT.iam.gserviceaccount.com" \
  --role=roles/secretmanager.secretAccessor >/dev/null
version=$(gc secrets versions describe latest --secret=sarm-discord --format='value(name)')
gc run services update sarm --region=us-central1 \
  --update-secrets="DISCORD_WEBHOOK_URL=sarm-discord:${version##*/}"
