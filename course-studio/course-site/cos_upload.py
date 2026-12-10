# -*- coding: utf-8 -*-
import json, os, urllib.request
from qcloud_cos import CosConfig, CosS3Client
from qcloud_cos.cos_exception import CosServiceError

BASE = os.path.dirname(os.path.abspath(__file__))
cfg = json.load(open(os.path.join(BASE, "cos_config.json"), encoding="utf-8"))

config = CosConfig(
    Region=cfg["region"],
    SecretId=cfg["secret_id"],
    SecretKey=cfg["secret_key"],
    Scheme="https",
)
client = CosS3Client(config)
BUCKET = cfg["bucket"]

LOCAL = os.path.join(BASE, "static", "courses", "audio", "c43ff96de5", "full.mp3")
KEY = "audio/c43ff96de5/full.mp3"

print("=== 上传 ===")
size = os.path.getsize(LOCAL)
print("本地文件:", LOCAL, size, "字节")
with open(LOCAL, "rb") as f:
    client.put_object(
        Bucket=BUCKET,
        Body=f,
        Key=KEY,
        ContentType="audio/mpeg",
        ACL="public-read",
        EnableMD5=False,
    )
print("上传完成，Key =", KEY)

print("\n=== 确认对象 ACL/元信息 ===")
head = client.head_object(Bucket=BUCKET, Key=KEY)
print("Content-Type:", head.get("Content-Type"))
print("Content-Length:", head.get("Content-Length"))

URL = "https://%s.cos.%s.myqcloud.com/%s" % (BUCKET, cfg["region"], KEY)
print("\n对象 URL:", URL)

print("\n=== 匿名访问（模拟浏览器，检查响应头）===")
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
req = urllib.request.Request(URL, method="GET")
try:
    with opener.open(req, timeout=60) as r:
        print("HTTP", r.status)
        for h in ["Content-Type", "Content-Disposition", "x-cos-force-download",
                  "Content-Length", "Accept-Ranges", "Cache-Control"]:
            print("%s: %s" % (h, r.headers.get(h)))
except urllib.error.HTTPError as e:
    print("HTTPError", e.code)
    for h in ["Content-Type", "Content-Disposition", "x-cos-force-download"]:
        print("%s: %s" % (h, e.headers.get(h)))
