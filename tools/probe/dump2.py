import sys, json
from mitmproxy import io

src, out = sys.argv[1], sys.argv[2]
KEEP = []
with open(src, 'rb') as f:
    for flow in io.FlowReader(f).stream():
        if not hasattr(flow, 'request') or flow.request is None:
            continue
        req = flow.request
        if 'reachacademy' not in req.pretty_host:
            continue
        if req.method == 'GET' and '/uploads/' in req.path:
            continue
        rec = {
            'method': req.method,
            'path': req.path.split('?')[0],
            'query': dict(list(req.query.items())[:15]),
            'status': getattr(flow.response, 'status_code', None) if flow.response else None,
            'req_headers': {k: v for k, v in req.headers.items()
                            if k.lower() in ('content-type', 'idempotency-key', 'x-organization-id', 'authorization')},
            'duration_ms': int((flow.response.timestamp_end - flow.request.timestamp_start) * 1000) if flow.response else None,
        }
        body = req.get_text(strict=False) or ''
        if req.method in ('POST', 'PUT', 'PATCH', 'DELETE') and body:
            rec['req_body'] = body[:6000]
        resp_body = ''
        try:
            resp_body = flow.response.get_text(strict=False) or '' if flow.response else ''
        except Exception:
            pass
        if resp_body:
            rec['resp_body'] = resp_body[:3000]
        KEEP.append(rec)

with open(out, 'w', encoding='utf-8') as f:
    json.dump(KEEP, f, ensure_ascii=False, indent=1)
print('记录', len(KEEP), '条 →', out)

# 只把写操作挑出来单列，便于直接看契约
writes = [r for r in KEEP if r['method'] in ('POST', 'PUT', 'PATCH', 'DELETE')]
print('\n=== 写请求', len(writes), '条 ===')
for r in writes:
    print(f"\n{r['method']} {r['path']}  → {r['status']}")
    if r['query']:
        print('  q:', json.dumps(r['query'], ensure_ascii=False)[:200])
    if r.get('req_body'):
        print('  body:', r['req_body'][:300].replace('\n', ' '))