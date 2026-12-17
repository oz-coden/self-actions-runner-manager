"""Compute Engine lifecycle for an isolated, short-lived runner."""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path


class ComputeEngine:
    def __init__(self, project, zone):
        if not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', project):
            raise ValueError('Expected a GCP project ID')
        if not re.fullmatch(r'[a-z]+-[a-z]+[0-9]+-[a-z]', zone):
            raise ValueError('Expected a GCP zone')
        self.project = project
        self.zone = zone

    def command(self, *args):
        return subprocess.check_output(
            ['gcloud', *args, '--project=' + self.project, '--quiet'],
            text=True, env={k: v for k, v in os.environ.items()
                            if k not in ('GH_TOKEN', 'GITHUB_TOKEN')})

    def check(self):
        billing = self.command('billing', 'projects', 'describe', self.project,
                               '--format=json')
        if not json.loads(billing).get('billingEnabled'):
            raise RuntimeError('Billing disabled')
        active = self.command('compute', 'instances', 'list',
                              '--filter=labels.purpose=sarm-pilot', '--format=json')
        if json.loads(active):
            raise RuntimeError('Existing pilot VM found')

    def create(self, name, config, startup):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / 'startup.sh'
            jit = Path(tmp) / 'jit'
            script.write_text(startup)
            jit.write_text(config)
            self.command('compute', 'instances', 'create', name, '--zone=' + self.zone,
                         '--machine-type=e2-standard-4', '--image-project=ubuntu-os-cloud',
                         '--image-family=ubuntu-2404-lts-amd64', '--boot-disk-size=30GB',
                         '--boot-disk-auto-delete', '--no-service-account', '--no-scopes',
                         '--no-restart-on-failure', '--max-run-duration=30m',
                         '--instance-termination-action=DELETE', '--labels=purpose=sarm-pilot',
                         f'--metadata-from-file=startup-script={script},jit={jit}')

    def delete(self, name):
        self.command('compute', 'instances', 'delete', name, '--zone=' + self.zone)
