#!/usr/bin/env bash
# Update an existing pilot deployment without resetting its secrets or deadline.
set -euo pipefail
: "${PROJECT:?Set PROJECT to the existing deployment project}"
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gc() { gcloud "$@" --project="$PROJECT" --region=us-central1; }
gc run services describe sarm --format=json | python3 -c '
import json, sys, datetime as dt
svc = json.load(sys.stdin)
cfg = {item["name"]:item.get("value") for item in svc["spec"]["template"]["spec"]["containers"][0]["env"]}
if cfg.get("SERVICE_URL") != svc["status"]["url"] or not cfg.get("TARGET"):
    sys.exit("Incomplete configuration")
if dt.datetime.fromisoformat(cfg["STOP_AT"]) <= dt.datetime.now(dt.timezone.utc)+dt.timedelta(minutes=30):
    sys.exit("Provisioning window closed")
print("Target:", cfg["TARGET"], "Enabled:", cfg.get("ENABLED"), "Deadline:", cfg["STOP_AT"])'
cp Dockerfile service.mjs ../boot.sh "$tmp/"
gc run deploy sarm --source="$tmp" --update-env-vars=MAX_RUNNERS=2 --quiet
