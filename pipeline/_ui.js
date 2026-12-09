const fs = require('fs');
const t = fs.readFileSync('E:\\插件\\cache\\js\\3235-3fee632039711f7f.js', 'utf8');
const i = t.indexOf('function h(');
console.log(t.slice(Math.max(0, i - 500), i + 700));