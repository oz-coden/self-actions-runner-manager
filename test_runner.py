import unittest
from unittest.mock import Mock, patch
import runner as r


class RunnerTests(unittest.TestCase):
    def test_private_admin_only(self):
        for private in [False, True]:
            for admin in [False, True]:
                self.assertEqual(r.trusted(dict(private=private, permissions=dict(admin=admin))),
                                 private and admin)

    def test_filters(self):
        run = dict(event='workflow_dispatch', head_branch='main', head_sha='abc',
                   status='queued', path='.github/workflows/runner-pilot.yml')
        self.assertTrue(r.eligible(run, 'main', 'abc'))
        for key in run:
            wrong = {**run, key: 'completed' if key == 'status' else 'other'}
            self.assertFalse(r.eligible(wrong, 'main', 'abc'))

    @patch('runner.time.sleep')
    @patch('runner.api')
    def test_wrong_label(self, api, sleep):
        run = dict(event='workflow_dispatch', head_branch='main', head_sha='abc',
                   status='queued', path='.github/workflows/runner-pilot.yml',
                   id=123, run_attempt=2)
        job = dict(status='queued', name='pilot', labels=['sarm-123-1'])
        api.side_effect = [dict(workflow_runs=[run]), dict(jobs=[job])] * 60
        self.assertRaises(TimeoutError, r.wait_job, 'repo', 'main', 'abc')

    @patch('runner.api', return_value={'status': 'completed'})
    def test_cancelled(self, api):
        vm = Mock()
        self.assertRaises(RuntimeError, r.serve, vm, 'repo', 1, 'label', 'script')
        vm.create.assert_not_called()

    @patch('runner.secrets.token_hex', return_value='test')
    @patch('runner.api')
    def test_cleanup(self, api, token):
        for outcome in ['success', 'failure', 'error']:
            vm = Mock()
            result = dict(status='completed', conclusion=outcome, runner_name='sarm-test')
            api.side_effect = [dict(status='queued'), dict(encoded_jit_config='dummy'),
                               RuntimeError() if outcome == 'error' else result]
            if outcome == 'error':
                self.assertRaises(RuntimeError, r.serve, vm, 'repo', 1, 'label', 'script')
            else:
                self.assertEqual(r.serve(vm, 'repo', 1, 'label', 'script'), outcome == 'success')
            vm.delete.assert_called_once_with('sarm-test')

    def test_vm_limits(self):
        vm = r.ComputeEngine('sample-project', 'us-central1-a')
        vm.command = Mock()
        vm.create('test', 'dummy-config', 'script')
        args = vm.command.call_args.args
        for flag in ['--instance-termination-action=DELETE', '--max-run-duration=30m',
                     '--no-service-account', '--boot-disk-auto-delete']:
            self.assertIn(flag, args)
        self.assertNotIn('dummy-config', str(args))
