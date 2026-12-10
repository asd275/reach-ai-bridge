"配置加载：支持多供应商（providers + active_provider），下游统一拿到扁平 api_key/base_url/model"
import json, os

CONFIG = os.path.join(os.path.dirname(__file__), "config.json")
DEFAULT = {"api_key": "", "base_url": "https://api.deepseek.com", "model": "deepseek-flash"}


def load_config(provider=None):
    """返回当前供应商的扁平配置（api_key/base_url/model），下游 _chat 等无需改动。

    - 新结构：读 providers，按 provider 参数或 active_provider 选择；
    - 旧结构（扁平、无 providers）：原样返回，保持向后兼容。
    """
    if not os.path.exists(CONFIG):
        return dict(DEFAULT)
    raw = json.load(open(CONFIG, encoding="utf-8"))
    providers = raw.get("providers")
    if not providers:
        return raw  # 旧扁平结构，直接返回
    name = provider or raw.get("active_provider")
    if name not in providers:
        name = next(iter(providers))  # 兜底取第一个，避免 KeyError
    cfg = dict(providers[name])
    cfg["provider"] = name
    return cfg


def list_providers():
    """返回 (供应商列表, 当前激活名)，供前端/API 展示与切换。"""
    if not os.path.exists(CONFIG):
        return [], None
    raw = json.load(open(CONFIG, encoding="utf-8"))
    providers = raw.get("providers")
    if not providers:
        return [], None
    return list(providers.keys()), raw.get("active_provider")


def _ui_whitelist(raw):
    """UI 允许展示/切换的供应商白名单。

    config.json 里配 "ui_providers": ["deepseek"] 时，只有名单内的供应商会出现在
    前端选择器里，也只能被切换过去；某个供应商的 api_key 仍留在配置中不动，删掉
    白名单这一项即可整体恢复（可逆，不需要重新填 key）。缺省或空数组 = 不过滤。
    """
    w = raw.get("ui_providers")
    if isinstance(w, list) and w:
        return [str(x) for x in w]
    return None


def provider_options():
    """给前端的供应商选项（只含展示信息，绝不含 api_key/base_url 明文）。"""
    if not os.path.exists(CONFIG):
        return []
    raw = json.load(open(CONFIG, encoding="utf-8"))
    providers = raw.get("providers") or {}
    active = raw.get("active_provider")
    wl = _ui_whitelist(raw)
    out = []
    for name, cfg in providers.items():
        if wl is not None and name not in wl:
            continue
        out.append({
            "name": name,
            "label": cfg.get("label") or name,
            "model": cfg.get("model", ""),
            "has_key": bool(cfg.get("api_key")),
            "active": name == active,
        })
    return out


def set_active_provider(name):
    """切换默认供应商并落盘；返回新的完整配置（不含明文 key）。name 不存在或在 UI 白名单外时抛 ValueError。"""
    if not os.path.exists(CONFIG):
        raise ValueError("config.json 不存在")
    raw = json.load(open(CONFIG, encoding="utf-8"))
    providers = raw.get("providers") or {}
    if name not in providers:
        raise ValueError("未知供应商：%s" % name)
    wl = _ui_whitelist(raw)
    if wl is not None and name not in wl:
        raise ValueError("该供应商已在界面停用：%s" % name)
    raw["active_provider"] = name
    tmp = CONFIG + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(raw, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG)  # 原子替换，避免半截文件被并发读取
    return load_config()

