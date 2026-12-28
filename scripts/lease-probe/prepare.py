"""Create one untracked harness copy per experiment. Never write into the checkout."""
from pathlib import Path
from hashlib import sha256
import sys

source, dest = map(Path, sys.argv[1:])
expected = {
    'benchmark-limited.mjs':'333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18',
    'benchmark-project-fairness.mjs':'f42c07ccb8d76fb0d052f027ed338250036d472a4e0aa219f7c916686ba1048b',
}
dest.mkdir()
for file, checksum in expected.items():
    code=(source/file).read_text()
    if sha256(code.encode()).hexdigest()!=checksum:
        raise ValueError('Unexpected measurement script '+file)
    if file == 'benchmark-project-fairness.mjs':
        code="import { probeLease } from './lease-probe.mjs';\n"+code
        for old, new in [
            ('const [{ token, quick, bulk }]','const [{ token, quick, bulk, probeEpoch }]'),
            ("checksum: checksum.digest('hex'), attempts", "checksum: checksum.digest('hex'), attempts, producer_offset: ms(performance.timeOrigin + start - probeEpoch)"),
            ('    const cpu = process.cpuUsage(),','    const probe = probeLease(app, db);\n    const cpu = process.cpuUsage(),'),
            ('stop = await startResearchWorker();','stop = await probe.begin(start, startResearchWorker);'),
            ('producer.send({ token, quick, bulk });','producer.send({ token, quick, bulk, probeEpoch: performance.timeOrigin + start });'),
            ('    const elapsed = ms(performance.now() - start);','    const elapsed = ms(performance.now() - start);\n    probe.stop();'),
            ('        cpu: process.cpuUsage(cpu),','        cpu: process.cpuUsage(cpu),\n        probe: probe.data(),'),
        ]:
            if code.count(old)!=1:
                raise ValueError('Harness timing anchor changed')
            code=code.replace(old,new)
    (dest/file).write_text(code)
(dest/'lease-probe.mjs').write_bytes(Path(__file__).with_name('lease-probe.mjs').read_bytes())
for file in sorted(dest.iterdir()):
    print(sha256(file.read_bytes()).hexdigest()+'  '+file.name)
