# -*- coding: utf-8 -*-
"""引擎验证：用手工固定的工业革命数据（覆盖全部 5 种布局）注入确定性模板，
产出一个测试 HTML，供真实浏览器截图核对。不调用任何 GPT。"""
import os, json

ROOT = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(ROOT, "collage_template.html")

SAMPLE = {
    "title": "工业革命",
    "scenes": [
        {  # 1 hero 开场
            "layout": "hero",
            "kicker": "18世纪60年代 · 起源于英国",
            "headline": ["蒸汽", "改变世界"],
            "hl": "蒸汽",
            "deck": "机器生产逐步取代手工劳动\n人类从农业社会迈入工业社会",
            "print": {"scene": "factory", "seed": 11},
            "narration": "两百多年前，英国的工厂里冒出了一种新东西，它叫机器，整个世界从此换了模样。",
        },
        {  # 2 split 起源：纺纱机
            "layout": "split",
            "headline": ["一切从", "纺纱开始"],
            "hl": "纺纱",
            "print": {"scene": "spinning", "seed": 12},
            "clipping": {
                "kicker": "技术突破",
                "head": ["珍妮纺纱机", "1764年"],
                "headPx": 28,
                "deck": "一台机器同时纺出多根纱\n效率是手工纺车的数十倍\n棉纺织业最先被改造",
                "deckPx": 17,
                "hl": "数十倍",
            },
            "narration": "工业革命不是一下子发生的，它从最普通的穿衣问题开始：人们需要更多、更便宜的布。",
        },
        {  # 3 collage 多发明拼贴
            "layout": "collage",
            "headline": ["发明接连涌现"],
            "cards": [
                {"type": "print", "scene": "steamengine", "seed": 13},
                {"type": "clipping", "kicker": "动力", "head": ["改良蒸汽机"], "headPx": 24,
                 "deck": "瓦特 1785年\n蒸汽成为通用动力", "deckPx": 15},
                {"type": "print", "scene": "train", "seed": 14},
                {"type": "clipping", "kicker": "交通", "head": ["蒸汽机车"], "headPx": 24,
                 "deck": "铁路把城市连起来\n运输又快又便宜", "deckPx": 15},
                {"type": "print", "scene": "ship", "seed": 15},
                {"type": "clipping", "kicker": "能源", "head": ["煤与铁"], "headPx": 24,
                 "deck": "煤炭驱动机器\n钢铁建造机器", "deckPx": 15},
            ],
            "narration": "有了蒸汽机这个万能动力，火车、轮船、工厂一个接一个出现，发明像链条一样互相推动。",
        },
        {  # 4 chart 数据
            "layout": "chart",
            "bigNumber": ["数十倍"],
            "headline": ["产量爆炸式增长"],
            "chart": {
                "type": "bar",
                "title": "英国原煤产量（示意，单位：百万吨）",
                "data": [6, 10, 16, 30, 49],
                "labels": ["1770", "1800", "1830", "1850", "1870"],
                "max": 55,
            },
            "deck": "能源与产品的产量不是慢慢增加，而是几十年里翻了几番，这就是工业化的速度。",
            "narration": "数字最能说明问题：同样的时间，机器能产出过去想都不敢想的煤、铁和布。",
        },
        {  # 5 takeaway 总结
            "layout": "takeaway",
            "headline": ["它到底改变了什么"],
            "hl": "改变",
            "items": [
                "生产方式：手工劳动 → 机器大生产",
                "人口分布：农村 → 城市，城市化加速",
                "社会结构：形成工业资产阶级与工人阶级",
            ],
            "arrow": 1,
            "narration": "工业革命改变的不只是怎么生产，还有人住在哪里、社会分成哪些阶层，现代世界就这样开始了。",
        },
    ],
}


def render(data, out_path):
    tpl = open(TEMPLATE, encoding="utf-8").read()
    tpl = tpl.replace("__TITLE__", data["title"])
    tpl = tpl.replace("__DATA__", json.dumps(data, ensure_ascii=False))
    open(out_path, "w", encoding="utf-8").write(tpl)
    return out_path


if __name__ == "__main__":
    preview = os.path.join(os.path.dirname(ROOT), "style-preview", "collage_sample_1.html")
    p = render(SAMPLE, preview)
    print("已渲染：", p)
