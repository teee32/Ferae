#!/usr/bin/env python3
"""Offline SQL diagnostic for one-service, one-batch-worker synthetic runs. Python 3.10+."""
import argparse
from collections import Counter
from hashlib import sha256
import json
import math
from pathlib import Path
import re

R = 'ad87f52a279ec65c1bdbe54226f95f0a2b784318'
TOOLS = {
    'benchmark-limited.mjs': '333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18',
    'benchmark-project-fairness.mjs': '9841f2a18ad0bbc4b8450ac6974d1e4c1a2a4c4af963b267a1c2f023724e878b',
    'lease-probe.mjs': '5eef39e7b0453f521f26633e52af938c508c5082e1a0d6cf5aa0e4656fb8c0e0',
}
CHECKSUM = 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb'
SCHEDULE = sorted([(i*200, False) for i in range(40)] + [(80+333*i, True) for i in range(24)])
CONTROL = ('heartbeat', 'document', 'revision', 'renew.access')
KINDS = CONTROL + tuple(('claim pdf.claim cancel.scope cancel.write finish source.hash progress stage.open stage.insert '
                         'stage.check publish.fence publish.access publish.revision enqueue BEGIN COMMIT ROLLBACK other').split())
ACTORS = 'upload cancel batch interactive worker driver'.split()
STAGES = 'none idle claim entry prepare staging prepublish publishing exit'.split()
SCHEMA = {'checkout': 'who parse stage tx at queued get end sql', 'sql': 'phase at end failed lost'}
MIB = 2**20


def check(value, reason='Invalid lease probe data'):
    if not value:
        raise ValueError(reason)


def keys(obj, names):
    check(type(obj) is dict and obj.keys() == set(names.split()), 'Unexpected fields in capture')


def number(*args):
    check(all(type(x) in (float, int) and math.isfinite(x) and x >= 0 for x in args))


def unique(items):
    record = dict(items)
    check(len(record) == len(items), 'Duplicate JSON key')
    return record


def parse(text):
    return json.loads(text, object_pairs_hook=unique)


def capture(root):
    check((root/'complete').read_text() == '')
    panel, sha, rounds, node = (root/'manifest').read_text().split()
    check(rounds in list('123456'))
    manifest = ''
    for name, digest in TOOLS.items():
        check(sha256((root/'work'/name).read_bytes()).hexdigest() == digest, 'Unexpected harness '+name)
        manifest += digest+'  '+name+'\n'
    check((root/'scripts.sha256').read_text() == manifest)
    records = []
    hashes = ''
    for i in range(1, int(rounds)+1):
        data = (root/f'{i}.raw').read_bytes()
        hashes += sha256(data).hexdigest()+f'  {i}.raw\n'
        records.append([parse(line) for line in data.decode().splitlines()])
    check((root/'raw.sha256').read_text() == hashes)
    return dict(version=1, panel=panel, sha=sha, node=node, tools=TOOLS, fields=SCHEMA, records=records)


def reshape(panel, packing):
    # Reversible positional encoding. Keep unrecognized fields out of the public file.
    def convert(item, kind):
        fields = SCHEMA[kind].split()
        if packing:
            return [item.get(name) for name in fields]
        check(type(item) is list and len(item) == len(fields))
        return {key: v for key, v in zip(fields, item) if v is not None}
    for _, s, *_ in panel['records']:
        spans = s['probe']['spans']
        for i, item in enumerate(spans):
            if not packing:
                item = convert(item, 'checkout')
            item['sql'] = [convert(q, 'sql') for q in item['sql']]
            spans[i] = convert(item, 'checkout') if packing else item


def validate_run(record, compiled):
    check(type(record) is list and len(record) == (3 if compiled else 2))
    client, s, *limits = record
    keys(client, 'checksum attempts producer_offset')
    check(client['checksum'] == CHECKSUM and len(client['attempts']) == 64)
    number(client['producer_offset'])
    for i, (a, (at, short)) in enumerate(zip(client['attempts'], SCHEDULE)):
        keys(a, 'short at sent duration bytes')
        check(a['short'] is short and a['at'] == at)
        check(a['bytes'] == (96 if short else 261890)+(0 if i < 10 else 2 if short else 200))
        number(a['at'], a['sent'], a['duration'])
        check(a['sent'] >= at-2.01 and 0 < a['duration'] <= 30000)
    keys(s, 'elapsed_ms attempt_audit cancel_http_ms peak waiting loop_p95 cpu probe jobs'+(' compiled memory' if compiled else ''))
    keys(s['attempt_audit'], 'rechecks elapsed_ms')
    keys(s['cpu'], 'user system')
    number(s['elapsed_ms'], s['cancel_http_ms'], s['peak'], s['waiting'], s['loop_p95'], *s['cpu'].values(), *s['attempt_audit'].values())
    check(0 < s['elapsed_ms'] <= 180000 and 0 < s['cancel_http_ms'] <= 10000)
    if compiled:
        check(s['compiled'] is True)
        keys(s['memory'], 'heap_limit start_used peak_used major_collections major_ms total_gc_ms max_gc_ms')
        number(*s['memory'].values())
        lim = limits[0]
        keys(lim, 'application database sum_peak samples verified_samples old_space_mib affinity node_data_limit_mib postgres_data_limit_mib observed_app_data observed_pg_data')
        number(*lim.values())
        check(lim['affinity'] == 0 and lim['old_space_mib'] == 256 and lim['sum_peak'] <= 1024*MIB)
        check(lim['verified_samples'] > 0 and lim['samples'] >= 10*lim['verified_samples'])
        check(lim['node_data_limit_mib'] == 4096 and lim['postgres_data_limit_mib'] == 192)
    jobs = s['jobs']
    check(len(jobs) == 64)
    for i, j in enumerate(jobs):
        keys(j, 'short status attempt_status attempts published queue_ms execution_ms next_ms')
        check(type(j['short']) is bool and j['attempts'] == 1)
        check(j['attempt_status'] == j['status'] and j['status'] in ('succeeded', 'cancelled'))
        check(j['published'] is (j['status'] == 'succeeded') and (j['published'] or not j['short']))
        number(j['queue_ms'], j['execution_ms'])
        if i == 63:
            check(j['next_ms'] is None and j['published'])
        else:
            number(j['next_ms'])
    check(sum(j['short'] for j in jobs) == 24 and sum(j['published'] for j in jobs) == 63)
    probe = s['probe']
    keys(probe, 'end requests spans')
    number(probe['end'])
    check(probe['requests'] == {'upload': 64, 'cancel': 1})
    spans = probe['spans']
    check(type(spans) is list and spans)
    for row in spans:
        check(set(row) <= set(SCHEMA['checkout'].split()))
        check(row['who'] in ACTORS and row['stage'] in STAGES and type(row['tx']) is bool)
        check(type(row['parse']) is int and 0 <= row['parse'] <= 64)
        number(row['at'], row['queued'])
        check(row['at'] <= probe['end'])
        last = row['at']
        if 'get' in row:
            number(row['get'])
            check(row['get'] >= last)
            last = row['get']
        check(type(row['sql']) is list)
        for q in row['sql']:
            check(set(q) <= set(SCHEMA['sql'].split()) and q['phase'] in KINDS)
            check('failed' not in q and ('lost' not in q or q['lost'] is True))
            number(q['at'])
            check('get' in row and q['at'] >= last)
            last = q['at']
            if 'end' in q:
                number(q['end'])
                check(q['end'] >= last)
        # Independent promises may issue SQL before a prior statement drains.
        if 'end' in row:
            number(row['end'])
            check('get' in row and row['end'] >= last and all('end' in q and q['end'] <= row['end'] for q in row['sql']))
            check(row['tx'] or len(row['sql']) == 1)
    check([r['parse'] for r in spans if r['who'] == 'batch' and r['parse']] == list(range(1,65)), 'Lost batch attribution')
    check(all(any(r['who'] == actor for r in spans) for actor in ACTORS), 'Lost actor attribution')
    check(any(q['phase'] == 'pdf.claim' for r in spans if r['who'] == 'driver' for q in r['sql']), 'PDF poll not observed')
    check(sum(q['phase'] == 'cancel.write' for r in spans if r['who'] == 'cancel' for q in r['sql']) == 1)
    check(sum(q['phase'] == 'cancel.scope' for r in spans if r['who'] == 'cancel' for q in r['sql']) == 2)


def validate(panel, sha):
    keys(panel, 'version panel sha node tools fields records')
    check(panel['version'] == 1 and panel['panel'] in ('compiled','fair'))
    check(panel['tools'] == TOOLS and panel['fields'] == SCHEMA)
    check(re.fullmatch(r'v\d+\.\d+\.\d+',panel['node']))
    check(panel['sha'] == sha and re.fullmatch(r'[a-f0-9]{40}',sha), 'Expected pinned application SHA')
    check(type(panel['records']) is list and 1 <= len(panel['records']) <= 6)
    for row in panel['records']:
        validate_run(row, panel['panel'] == 'compiled')
    check(len({str(r[0]['attempts']) for r in panel['records']}) == len(panel['records']))

def category(row):
    if row['who'] != 'worker':
        return row['who']
    if row['tx']:
        return 'index'
    if row['sql'] and row['sql'][0]['phase'] in CONTROL:
        return row['sql'][0]['phase']
    return 'worker.other'


def occupancy(rows, pool, low, high):
    # Integrate actual intersections, not coarsely sampled counters or sums of P95s.
    events = []
    for i, r in enumerate(rows):
        t, g, stop = r['at'], r.get('get',high), r.get('end',high)
        for a,b,action in ((t,g,'waiting'),(g,stop,'held')):
            a, b = max(a,low), min(b,high)
            if b > a:
                events.append((a,1,action,i))
                events.append((b,0,action,i))
    active = {'waiting':set(), 'held':set()}
    totals = Counter()
    last = low
    for t, add, action, i in sorted(events):
        duration = t - last
        if duration > 0:
            held = active['held']
            check(len(held) <= pool, 'Recorded simultaneous holders exceed pool size')
            names = {category(rows[j]) for j in held}
            full = len(held) == pool
            if full:
                totals['busy'] += duration
            has_control = bool(names.intersection(CONTROL))
            for j in held:
                totals[category(rows[j]), 'hold'] += duration
            for j in active['waiting']:
                role = category(rows[j])
                totals[role, 'wait'] += duration
                if full:
                    totals[role, 'full'] += duration
                    if has_control:
                        totals[role, 'control'] += duration
                    if 'index' in names:
                        totals[role, 'index'] += duration
                    if 'index' in names and has_control:
                        totals[role, 'both'] += duration
                    if 'upload' in names:
                        totals[role, 'upload'] += duration
                    if any(category(rows[h]) == 'index' and rows[h]['parse'] == rows[j]['parse'] for h in held):
                        totals[role, 'own'] += duration
        active[action].add(i) if add else active[action].remove(i)
        last = t
    return totals


def fmt(v):
    return f'{v:.2f}'


def pair(xs):
    xs = sorted(xs)
    return ' / '.join(fmt(xs[math.ceil(p*len(xs))-1]) for p in [.5,.95]) if xs else '—'


def row(*args):
    print('| '+' | '.join(str(x) for x in args)+' |')


def header(*args):
    print()
    row(*args)
    row('---',*['---:' for _ in args[1:]])


def windows(source):
    for slot in ('全部','首秒','随后七秒','八秒后'):
        sets = []
        for c,s,*_ in source:
            end = s['probe']['end']
            offset = c['producer_offset']
            lo, hi = {'全部':(0,end),'首秒':(offset,offset+1000),'随后七秒':(offset+1000,offset+8000),
                      '八秒后':(offset+8000,end)}[slot]
            sets.append((s['probe']['spans'],lo,min(hi,end)))
        yield slot,sets


def window_tables(records, pool):
    header('客户端窗口','来源','借用数','SQL 数','取连接 P50 / P95','SQL 在途 P50 / P95','窗内等连接','窗内持有连接','窗内满池时等待')
    overlap, focus = [], []
    for slot,sets in windows(records):
        occ = Counter()
        queries, checkouts, selected = {}, {}, {}
        for spans,lo,hi in sets:
            occ.update(occupancy(spans,pool,lo,hi))
            for r in spans:
                role = category(r)
                if lo <= r['at'] < hi:
                    checkouts.setdefault(role,[]).append(r)
                for q in r['sql']:
                    if lo <= q['at'] < hi:
                        queries.setdefault(role,[]).append(q)
                        if q['phase'] == 'claim':
                            label = role+'.claim.'+('hit' if r['parse'] else 'empty')
                        elif r['who'] == 'cancel':
                            label = q['phase'] if q['phase'].startswith('cancel.') else 'cancel.other'
                        elif r['who']=='worker' and q['phase'] in CONTROL+('publish.access','publish.fence'):
                            label = q['phase']
                        else:
                            continue
                        selected.setdefault(label,[]).append((r,q))
        for label, entries in sorted(selected.items()):
            times = [q['end']-q['at'] for r,q in entries if 'end' in q]
            # The parent transaction's single checkout is charged to the claim CTE only.
            waits = [r['get']-r['at'] for r,q in entries if not r['tx'] or q['phase']=='claim']
            focus.append((slot,label,len(entries),pair(waits),fmt(sum(waits)) if waits else '—',pair(times),fmt(sum(times))))
        for role in ['upload','cancel',*CONTROL,'batch','interactive','index','worker.other','driver']:
            q, c = queries.get(role,[]), checkouts.get(role,[])
            if not (c or q or occ[role,'wait'] or occ[role,'hold']):
                continue
            row(slot,role,len(c),len(q),pair(x['get']-x['at'] for x in c if 'get' in x),
                pair(x['end']-x['at'] for x in q if 'end' in x),fmt(occ[role,'wait']),fmt(occ[role,'hold']),fmt(occ[role,'full']))
        elapsed = sum(max(hi-lo,0) for _,lo,hi in sets)
        overlap.append((slot,elapsed,occ))
    header('按 SQL 发起归窗','语句','次数','关联取连接 P50 / P95','关联取连接合计','在途 P50 / P95','在途合计')
    for data in focus:
        row(*data)
    header('窗口','等待方','全部等待','满池等待','满池且复查持有','满池且索引持有','满池且两者持有','满池且上传持有','满池且同一作业索引持有','满池时间/窗长')
    for slot,elapsed,occ in overlap:
        for target, group in [('upload',['upload']),('cancel',['cancel']),('access',CONTROL)]:
            if not any(occ[k,'wait'] for k in group):
                continue
            row(slot,target,*[fmt(sum(occ[k,stat] for k in group)) for stat in ('wait','full','control','index','both','upload','own')],
                fmt(occ['busy'])+' / '+fmt(elapsed))


def parse_stats(records, show):
    items = []
    stage_counts = Counter()
    for index, (client,s,*_) in enumerate(records,1):
        spans = s['probe']['spans']
        for seq, job in enumerate(s['jobs'],1):
            rows = [r for r in spans if r['parse']==seq and r['who'] in ('worker','batch')]
            q = [x for r in rows for x in r['sql']]
            n = Counter(x['phase'] for x in q)
            selected = [r for r in rows if category(r) in CONTROL]
            claim = [r for r in rows if r['who']=='batch']
            check(len(claim) == n['claim'] == 1, 'Missing or duplicate batch claim')
            if job['published']:
                expected = 4+n['stage.insert']
                check(n['document'] == n['revision'] and n['document']+n['renew.access'] == expected,
                      'Unrecognized access path in successful parse '+str(seq))
                check(n['heartbeat'] >= n['document'])
            def wait(row):
                return row['get']-row['at']
            def split_phase(phase):
                selected_rows = [r for r in selected if category(r) == phase]
                held = sum(wait(r) for r in selected_rows if 'get' in r)
                inflight = sum(x['end']-x['at'] for r in selected_rows for x in r['sql'] if 'end' in x)
                return f'{len(selected_rows)} / {held:.2f} / {inflight:.2f}' if selected_rows else '—'
            for r in selected:
                stage_counts[r['stage'],category(r)] += 1
            items.append(dict(run=index, seq=seq, group='取消' if not job['published'] else '短' if job['short'] else '长',
                              by_phase=[split_phase(p) for p in CONTROL], execution=job['execution_ms'], start=claim[0]['at']-client['producer_offset'], n=n,
                              claim_wait=wait(claim[0]), claim_sql=sum(x['end']-x['at'] for x in q if x['phase']=='claim'),
                              ctl_wait=sum(wait(r) for r in selected if 'get' in r),
                              ctl_sql=sum(x['end']-x['at'] for r in selected for x in r['sql'] if 'end' in x)))
    header('解析类型','数目','heartbeat','document','revision','renew.access','每项等连接 P50 / P95','每项复查 SQL P50 / P95',
           '每项领取取连接 P50 / P95','领取 CTE P50 / P95','执行 P50 / P95')
    for kind in ['长','短','取消']:
        rows = [x for x in items if x['group']==kind]
        row(kind,len(rows),*[sum(x['n'][p] for x in rows) for p in CONTROL],
            *[pair(x[k] for x in rows) for k in ('ctl_wait','ctl_sql','claim_wait','claim_sql','execution')])
    header('发起复查阶段', *CONTROL)
    for stage in STAGES:
        if any(stage_counts[stage,key] for key in CONTROL):
            row(stage, *[stage_counts[stage,key] for key in CONTROL])
    if show:
        print('\n每项只成功领取一次。四个复查列依次为该项的调用次数、取连接合计和 SQL 在途合计。')
        header('轮次.领取序号','类型','申请领取时刻','领取取连接','领取 CTE',*CONTROL,'复查等连接','复查 SQL','暂存批数','尝试执行')
        for x in items:
            row(str(x['run'])+'.'+str(x['seq']), x['group'], fmt(x['start']),fmt(x['claim_wait']),fmt(x['claim_sql']),
                *x['by_phase'],fmt(x['ctl_wait']),fmt(x['ctl_sql']),x['n']['stage.insert'],fmt(x['execution']))


def render(panel, show):
    records = panel['records']
    pool = 2 if panel['panel']=='compiled' else 5
    print('##', panel['panel'],panel['sha'], '·',len(records),'轮 · 池',pool,'· Node',panel['node'])
    print('\n仅插桩诊断。单位为 ms。载入客户端的相对起点为零，首秒与随后七秒分别为 [0,1000) 与 [1000,8000)。')
    print('每个连接借用只计一次等待。调用数按开始时刻归窗，完整样本计算分位。等待与占用累计量裁剪到窗口。')
    header('轮','HTTP P50 / P95','首秒 HTTP P50 / P95','取消 HTTP','取消结束至再领','发布/s','复查取连接数','SQL 数','未结束借用')
    for i,(client,s,*_) in enumerate(records,1):
        spans = s['probe']['spans']
        attempts = client['attempts']
        row(i, pair(a['duration'] for a in attempts),pair(a['duration'] for a in attempts if a['at']<1000),
            fmt(s['cancel_http_ms']),fmt(next(j['next_ms'] for j in s['jobs'] if not j['published'])),fmt(63000/s['elapsed_ms']),
            sum(category(r) in CONTROL for r in spans),sum(len(r['sql']) for r in spans),sum('end' not in r for r in spans))
    window_tables(records,pool)
    counts = Counter((r['who'],q['phase']) for _,s,*_ in records for r in s['probe']['spans'] for q in r['sql'])
    header('查询来源','识别的 SQL 类型与次数')
    for actor in ACTORS:
        row(actor,'，'.join(f'{k} {counts[actor,k]}' for k in KINDS if counts[actor,k]))
    parse_stats(records,show)
    print('\naccess 包含 heartbeat、document、revision 和 renew.access。SQL 在途并非数据库 CPU 时间，满池重叠不代表因果。')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument('--capture',type=Path)
    src.add_argument('--file',type=Path)
    p.add_argument('--sha',default=R)
    p.add_argument('--write',type=Path)
    p.add_argument('--per-job',action='store_true')
    args = p.parse_args()
    if args.write and not args.capture:
        p.error('--write requires --capture')
    if args.capture:
        data = capture(args.capture)
    else:
        data = parse(args.file.read_text())
        reshape(data,False)
    validate(data,args.sha)
    render(data,args.per_job)
    if args.write:
        reshape(data,True)
        text = json.dumps(data,allow_nan=False,separators=(',',':'))+'\n'
        decoded = parse(text)
        reshape(decoded,False)
        validate(decoded,args.sha)
        with args.write.open('x') as file:
            file.write(text)


if __name__ == '__main__':
    main()
