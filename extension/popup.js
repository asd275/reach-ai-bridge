async function refresh() {
  const conn = document.getElementById('conn');
  const tabsEl = document.getElementById('tabs');
  const netEl = document.getElementById('net');

  try {
    const r = await fetch('http://127.0.0.1:8787/health', { cache: 'no-store' });
    const j = await r.json();
    conn.textContent = j.connected ? '已连接' : '桥在跑，插件未连上';
    conn.className = j.connected ? 'ok' : 'bad';
  } catch (e) {
    conn.textContent = '未启动';
    conn.className = 'bad';
  }

  const tabs = await chrome.tabs.query({ url: 'https://teacher.reachacademy.cn/*' });
  tabsEl.textContent = tabs.length + ' 个';

  const { net = [] } = await chrome.storage.local.get('net');
  const uniq = new Set(net.map(n => n.method + ' ' + n.url.split('?')[0]));
  netEl.textContent = net.length + ' 条 / ' + uniq.size + ' 种';
}

document.getElementById('refresh').addEventListener('click', refresh);
refresh();