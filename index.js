const http = require('http');
const handler = require('serve-handler');
const path = require('path');
const fs = require('fs');

const FILES_DIR = path.join(__dirname, 'files');

// 确保 files 目录存在
if (!fs.existsSync(FILES_DIR)) {
  fs.mkdirSync(FILES_DIR);
}

const PROTECTED = ['index.js', 'package.json', 'package-lock.json', 'node_modules'];

const server = http.createServer(async (req, res) => {
  // 只允许访问 files 目录
  if (!req.url.startsWith('/')) req.url = '/' + req.url;
  const safeUrl = decodeURIComponent(req.url.replace(/\\+/g, '/'));
  const absPath = path.join(FILES_DIR, safeUrl);
  if (!absPath.startsWith(FILES_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (req.method === 'POST' && req.url.startsWith('/upload')) {
    // 上传接口：/upload?dir=xxx
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    let uploadDir = urlObj.searchParams.get('dir') || '/';
    uploadDir = path.join(FILES_DIR, uploadDir);
    if (!uploadDir.startsWith(FILES_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    let filename = decodeURIComponent(req.headers['x-filename'] || 'upload.bin');
    if (PROTECTED.includes(filename) || filename.includes('..')) {
      res.writeHead(400);
      res.end('Invalid filename');
      return;
    }
    const filePath = path.join(uploadDir, path.basename(filename));
    if (!filePath.startsWith(FILES_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const fileStream = fs.createWriteStream(filePath);
    req.pipe(fileStream);
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, filename: path.basename(filename) }));
    });
    req.on('error', (err) => {
      res.writeHead(500);
      res.end('Upload error');
    });
    return;
  }

  // 拦截 serve-handler 目录页面，注入拖拽上传脚本
  const _end = res.end;
  let injected = false;
  res.end = function (chunk, encoding, cb) {
    if (!injected && res.getHeader('Content-Type') && res.getHeader('Content-Type').includes('text/html') && chunk) {
      let html = chunk instanceof Buffer ? chunk.toString('utf8') : chunk;
      if (/<\/body>/.test(html)) {
        html = html.replace(/<\/body>/, `
<script>
(function(){
  // 拖拽上传全屏遮罩和交互
  let mask = document.createElement('div');
  mask.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(0,180,255,0.15);color:#0076ff;font-size:2em;pointer-events:none;transition:opacity 0.2s;';
  mask.innerHTML = '松开文件以上传';
  document.body.appendChild(mask);
  let dragCount = 0;
  function showMask() { mask.style.display = 'flex'; mask.style.opacity = '1'; }
  function hideMask() { mask.style.opacity = '0'; setTimeout(()=>{mask.style.display='none';},200); }
  window.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragenter', e => { e.preventDefault(); dragCount++; showMask(); });
  window.addEventListener('dragleave', e => { e.preventDefault(); dragCount--; if(dragCount<=0) { hideMask(); dragCount=0; } });
  window.addEventListener('drop', e => {
    e.preventDefault(); dragCount=0; hideMask();
    const files = e.dataTransfer.files;
    if (!files.length) return;
    let dir = location.pathname;
    if(!dir.endsWith('/')) dir = dir.substring(0, dir.lastIndexOf('/')+1);
    for (const file of files) {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload?dir=' + encodeURIComponent(dir));
      xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
      xhr.onload = () => { if(xhr.status===200) location.reload(); else alert('上传失败'); };
      xhr.onerror = () => alert('上传失败');
      xhr.send(file);
    }
  });
})();
</script>
</body>`);
        injected = true;
      }
      return _end.call(this, html, encoding, cb);
    }
    return _end.call(this, chunk, encoding, cb);
  };

  // 只允许访问 files 目录
  return handler(req, res, { public: FILES_DIR });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Serving files at http://localhost:${PORT}/`);
});
