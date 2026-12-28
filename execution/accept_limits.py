"""Optional Linux acceptance on a dedicated non-root account and local Docker daemon.

python3 execution/accept_limits.py --image ferae-linux:1
Add --calculix for a trusted image with ccx or its offline Debian packages in
/opt/debs. Use --cooperative-only separately to test an ordinary container
without limits. Exit 77 indicates an unavailable prerequisite or a refusal
to run with unverifiable limits. Exit 1 includes ineffective accepted limits.
"""
import argparse
import base64
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from uuid import uuid4

from service import Executor
from transport import ExecutionError


LIMITS = dict(cpu_cores=2, memory_mb=256, pids=64)
THREADS = 2
REFUSED = 'Container limits not verified by cgroup v2'
PROBE = """
import json, os
keys = ('OMP_NUM_THREADS', 'OMP_THREAD_LIMIT', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS',
        'BLIS_NUM_THREADS', 'NUMEXPR_NUM_THREADS', 'RAYON_NUM_THREADS')
print(json.dumps(dict(uid=os.geteuid(), affinity=len(os.sched_getaffinity(0)),
                      threads={k: os.getenv(k) for k in keys})))
"""
CGROUP = """
import json, os
from pathlib import Path
root = Path('/sys/fs/cgroup')
group = next((s[3:] for s in Path('/proc/self/cgroup').read_text().splitlines() if s.startswith('0::')), '')
sub = Path(group.lstrip('/'))
if '..' not in sub.parts and (root / sub / 'cgroup.procs').is_file():
    root /= sub
def value(key):
    try:
        return (root / key).read_text().strip()
    except OSError:
        return None
print(json.dumps(dict(member=str(os.getpid()) in (value('cgroup.procs') or '').split(),
                      cpu=value('cpu.max'), memory=value('memory.max'), pids=value('pids.max'))))
"""


def docker(*argv):
    return subprocess.run(['docker', *argv], capture_output=True, text=True, check=True, timeout=30).stdout.strip()


def run(rpc, program, args, threads=4, inputs=None, outputs=None):
    task = dict(agent=True, task=str(uuid4()))
    spec = dict(program=program, args=args, threads=threads, inputs=inputs or {}, outputs=outputs or [])
    rpc('run', **task, spec=spec)
    deadline = time.monotonic() + 45
    while True:
        result = rpc('status', **task)
        if result['state'] != 'running':
            assert result['state'] == 'succeeded', (program, result['state'])
            break
        if time.monotonic() >= deadline:
            rpc('cancel', **task)
            raise TimeoutError(program)
        time.sleep(.1)
    files = {}
    for key in ['stdout', *spec['outputs']]:
        response = rpc('fetch', **task, name=key)
        data = base64.b64decode(response['content'], validate=True)
        assert hashlib.sha256(data).hexdigest() == response['sha256']
        files[key] = data.decode()
    return files, task


def cooperative(rpc, report):
    for requested in (4, 1):
        files, task = run(rpc, 'python', ['-I', '-c', PROBE], requested)
        info = json.loads(files['stdout'])
        expected = min(requested, THREADS, info['affinity'])
        assert info['uid'] != 0 and set(info['threads'].values()) == {str(expected)}, info
        report['request_' + str(requested)] = info
    return task


def solver(rpc):
    # The optional image cache is prepared by the operator. Never fetch packages.
    run(rpc, 'python', ['-I', '-c', """
import os, shutil, subprocess
from pathlib import Path
if not shutil.which('ccx'):
    for pkg in sorted(Path('/opt/debs').glob('*.deb')):
        subprocess.run(['dpkg-deb', '-x', str(pkg), os.environ['TOOLS']], check=True)
assert shutil.which('ccx')
"""])
    # Two hexahedra with 10 x 10 mm cross-section, zero Poisson ratio, 10 kN load.
    lines = ['*NODE']
    for x in (0, 500, 1000):
        for y, z in ((0, 0), (10, 0), (10, 10), (0, 10)):
            lines.append(f'{len(lines)},{x},{y},{z}')
    lines += ['*ELEMENT,TYPE=C3D8,ELSET=BAR', '1,1,2,3,4,5,6,7,8', '2,5,6,7,8,9,10,11,12',
              '*NSET,NSET=TIP', '9,10,11,12', '*MATERIAL,NAME=STEEL', '*ELASTIC', '200000.,0.',
              '*SOLID SECTION,ELSET=BAR,MATERIAL=STEEL', '*BOUNDARY']
    lines += [f'{i},1,3' for i in range(1, 5)]
    lines += ['*STEP', '*STATIC', '*CLOAD', 'TIP,1,2500.', '*NODE PRINT,NSET=TIP', 'U', '*END STEP', '']
    inputs = {'bar.inp': base64.b64encode('\n'.join(lines).encode()).decode()}
    files, _ = run(rpc, 'calculix', ['bar'], inputs=inputs, outputs=['bar.dat'])
    cpus = [int(n) for n in re.findall(r'using up to\s+(\d+)\s+cpu', files['stdout'], re.I)]
    assert cpus and 1 <= min(cpus) <= max(cpus) <= THREADS, cpus
    rows = [row.split() for row in files['bar.dat'].splitlines()]
    tip = {int(r[0]): float(r[1]) for r in rows if len(r) == 4 and r[0].isdigit()}
    assert set(tip) == {9, 10, 11, 12} and all(math.isclose(v, .5, rel_tol=1e-6) for v in tip.values()), tip
    return dict(requested=4, reported_cpus=cpus, tip_mm=tip)


def effective(actual):
    try:
        quota, period = map(int, actual['cpu'].split())
        return (actual['member'] and period > 0 and quota == period * LIMITS['cpu_cores']
                and int(actual['memory']) == LIMITS['memory_mb'] * 2**20 and int(actual['pids']) == LIMITS['pids'])
    except (ValueError, TypeError, AttributeError):
        return False


def check_reuse(rpc, previous):
    # Service restart with stricter settings must leave previous results readable.
    for op, extra in [('attach', {}), ('programs', dict(agent=True)),
                      ('run', dict(agent=True, task=str(uuid4()), spec=dict(
                          program='python', args=['-c', 'pass'], inputs={}, outputs=[])))]:
        try:
            rpc(op, **extra)
        except ExecutionError as exc:
            assert str(exc) == REFUSED, str(exc)
        else:
            raise AssertionError('Unverified operation accepted: ' + op)
    assert rpc('status', **previous)['state'] == 'succeeded'
    result = rpc('fetch', name='stdout', **previous)
    assert hashlib.sha256(base64.b64decode(result['content'])).hexdigest() == result['sha256']


def exercise(root, args, report):
    owner = str(uuid4())
    modes = dict(workspace=dict(account='self', base=str(root), max_threads=THREADS))
    config = root / 'bindings.json'

    def binding(mode, eid):
        target = dict(owner=owner, host='local', modes=modes)
        config.write_text(json.dumps(dict(hosts=dict(local=dict(access='local')), targets=dict(check=target))))
        executor = Executor(json.loads(config.read_text()))
        return lambda op, **kw: executor.dispatch(dict(owner=owner, id=eid, mode=mode, target='check', op=op, **kw))

    local = str(uuid4())
    workspace = binding('workspace', local)
    workspace('attach')
    try:
        cooperative(workspace, report.setdefault('workspace', {}))
    finally:
        workspace('delete', confirm=local)
    assert not (root / local).exists()
    try:
        report['engine'] = docker('info', '--format', '{{.ServerVersion}} cgroup={{.CgroupVersion}} driver={{.CgroupDriver}}')
        image = docker('image', 'inspect', '--format', '{{.Id}}', args.image)
    except (FileNotFoundError, subprocess.CalledProcessError):
        report['status'] = 'docker_or_local_image_unavailable'
        return 77
    options = dict(image=image, max_threads=THREADS)
    if not args.cooperative_only:
        options['limits'] = LIMITS
    report['configuration'] = modes['container'] = options
    eid = str(uuid4())
    name = 'vibe-' + eid
    rpc = binding('container', eid)

    def exists(kind):
        return bool(docker(kind, 'ls', '-aq' if kind == 'container' else '-q', '--filter', 'name=' + name))

    assert not exists('container') and not exists('volume')
    try:
        rejected = False
        try:
            rpc('attach')
        except ExecutionError as exc:
            if args.cooperative_only or str(exc) != REFUSED:
                raise
            rejected = True
        if not args.cooperative_only:
            raw = docker('container', 'inspect', '--format',
                         '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}', name)
            nanos, memory, pids = map(int, raw.split())
            report['inspect'] = dict(nano_cpus=nanos, memory=memory, pids=pids)
            assert (nanos, memory, pids) == (LIMITS['cpu_cores'] * 10**9, LIMITS['memory_mb'] * 2**20, LIMITS['pids'])
            if rejected:
                assert docker('container', 'inspect', '--format', '{{.State.Running}}', name) == 'false'
                report.update(status='unverified_limits_refused', stopped=True)
                return 77
            files, _ = run(rpc, 'python', ['-I', '-c', CGROUP])
            actual = json.loads(files['stdout'])
            report['cgroup'] = actual
            report['enforced'] = effective(actual)
        previous = cooperative(rpc, report.setdefault('container', {}))
        if args.calculix:
            report['calculix'] = solver(rpc)
        if args.check_refusal:
            modes['container'] = dict(options, limits=LIMITS)
            rpc = binding('container', eid)
            check_reuse(rpc, previous)
            report['reuse_refused_history_readable'] = True
    finally:
        if exists('container'):
            rpc('delete', confirm=eid)
        report['cleaned'] = not exists('container') and not exists('volume')
        assert report['cleaned']
    if report.get('enforced') is False:
        report['status'] = 'hard_limits_not_enforced'
        return 1
    report['status'] = 'cooperative_only' if args.cooperative_only else 'passed'
    return 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True, help='Trusted local Docker image with Python and a non-root user')
    parser.add_argument('--calculix', action='store_true')
    parser.add_argument('--cooperative-only', action='store_true')
    parser.add_argument('--check-refusal', action='store_true',
                        help='With --cooperative-only, require rejection after imposing limits on this running container')
    args = parser.parse_args()
    if args.check_refusal and not args.cooperative_only:
        parser.error('--check-refusal requires --cooperative-only')
    if not __debug__ or os.geteuid() == 0:
        parser.error('Run as a non-root account without Python optimization')
    report = dict(status='failed')
    try:
        with tempfile.TemporaryDirectory(prefix='limits-') as base:
            code = exercise(Path(base), args, report)
    finally:
        print(json.dumps(report, indent=2))
    raise SystemExit(code)
