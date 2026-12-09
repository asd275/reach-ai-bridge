import sys, json
from mitmproxy import io

path = sys.argv[1]
rows = []
with open(path, 'rb') as f:
    for flow in io.FlowReader(f).stream():
        if not hasattr(flow, 'request') or flow.request is None:
            continue
        req = flow.request
        host = req.pretty_host
        if 'reachacademy' not in host:
            continue
        rows.append({
            'method': req.method,
            'host': host,
            'path': req.path.split('?')[0],
            'query': dict(list(req.query.items())[:12]),
            'status': getattr(flow.response, 'status_code', None) if flow.response else None,
            'ctype': req.headers.get('content-type', ''),
            'body': (req.get_text(strict=False) or '')[:400],
        })

print('reachacademy 请求数 =', len(rows))
seen = {}
for r in rows:
    key = f"{r['method']} {r['path']}"
    seen.setdefault(key, []).append(r)

print('不同端点 =', len(seen))
for k in sorted(seen):
    st = sorted({str(x['status']) for x in seen[k]})
    print(f"{k}  ×{len(seen[k])}  [{','.join(st)}]")

with open(sys.argv[2], 'w', encoding='utf-8') as f:
    json.dump(rows, f, ensure_ascii=False, indent=1)
print('明细已写', sys.argv[2])
