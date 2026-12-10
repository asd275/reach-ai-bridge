# -*- coding: utf-8 -*-
import os
from _geometry_gate import run_course_gate
ROOT = os.path.dirname(os.path.abspath(__file__))
url = "file:///" + os.path.join(ROOT, "static", "courses", "free_1113234351.html").replace("\\", "/")
ok, problems, jse = run_course_gate(url)
print("ok =", ok)
for pb in problems:
    print("页", pb["page"], "steps", pb.get("steps"), "detail", pb["detail"])
print("js_errors =", jse)
