#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
id ciuser >/dev/null 2>&1 && exit 0
apt-get -qq update
apt-get -qy install curl git ca-certificates libicu74 libkrb5-3 zlib1g libssl3t64 libatomic1
useradd -m -s /bin/bash ciuser
cd /home/ciuser
curl -fsSL --retry 3 '@URL@' -o runner.tar.gz
echo '@SHA@  runner.tar.gz' | sha256sum -c -
tar xzf runner.tar.gz
chown -R ciuser:ciuser /home/ciuser
config=$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/jit)
exec runuser -u ciuser -- ./run.sh --jitconfig "$config"
