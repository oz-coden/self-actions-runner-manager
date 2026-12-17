#!/usr/bin/env bash
# Use a separate bucket so that CI jobs cannot modify the launch ledger.
set -euo pipefail
: "${PROJECT:?Set PROJECT}" "${MONTHLY_STARTS:?Set MONTHLY_STARTS from 1 to 999}"
[[ $MONTHLY_STARTS =~ ^[1-9][0-9]{0,2}$ ]] || exit 2
gc() { gcloud "$@" --project="$PROJECT" --quiet; }
number=$(gc projects describe "$PROJECT" --format='value(projectNumber)')
bucket="sarm-ledger-$number"
if ! gc storage buckets describe "gs://$bucket" >/dev/null 2>&1; then
  gc storage buckets create "gs://$bucket" --location=us-central1 --uniform-bucket-level-access --public-access-prevention
fi
owner=$(gc storage buckets describe "gs://$bucket" --format='value(projectNumber)' --raw)
[[ $owner == "$number" ]] || { echo "Cannot verify bucket ownership"; exit 1; }
for role in objectViewer objectCreator; do
  gc storage buckets add-iam-policy-binding "gs://$bucket" \
    --member="serviceAccount:sarm-control@$PROJECT.iam.gserviceaccount.com" \
    --role="roles/storage.$role" >/dev/null
done
gc run services update sarm --region=us-central1 \
  --update-env-vars="LEDGER_BUCKET=$bucket,MONTHLY_STARTS=$MONTHLY_STARTS"
