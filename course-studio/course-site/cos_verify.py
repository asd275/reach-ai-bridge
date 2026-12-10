# -*- coding: utf-8 -*-
import json, os, sys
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

print("=== 列出全部存储桶 ===")
resp = client.list_buckets()
buckets = resp.get("Buckets", {}).get("Bucket", [])
for b in buckets:
    mark = "  <== 目标桶" if b["Name"] == cfg["bucket"] else ""
    print("- %s  地域:%s%s" % (b["Name"], b.get("Location", ""), mark))

print("\n=== 验证目标桶可访问 ===")
try:
    client.head_bucket(Bucket=cfg["bucket"])
    print("head_bucket 成功，桶存在且密钥有权限")
except CosServiceError as e:
    print("head_bucket 失败:", e.get_status_code(), e.get_error_code(), e.get_error_msg())

print("\n=== 桶内现有对象 ===")
try:
    objs = client.list_objects(Bucket=cfg["bucket"])
    contents = objs.get("Contents", [])
    if not contents:
        print("(空桶)")
    for o in contents:
        print("-", o["Key"], o["Size"], "字节")
except CosServiceError as e:
    print("list_objects 失败:", e.get_status_code(), e.get_error_code())
