const http = require('http');
const handler = require('serve-handler');
const path = require('path');
const fs = require('fs');

const FILES_DIR = path.join(__dirname, 'files');

// 确保 files 目录存在
if (!fs.existsSync(FILES_DIR)) {
  fs.mkdirSync(FILES_DIR);
}
const FILES_REAL_DIR = fs.realpathSync(FILES_DIR);

/**
 * 校验目标路径是否严格位于基准目录内部（防止同级前缀绕过）
 */
function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 向上查找目标路径最近的已存在祖先目录
 */
function getNearestExistingDir(targetPath) {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return current;
}

const server = http.createServer(async (req, res) => {
  // 解析并规范化请求 URL，分离 pathname 与 searchParams
  let urlObj;
  let safePathname;
  try {
    const host = req.headers.host || 'localhost';
    urlObj = new URL(req.url || '/', `http://${host}`);
    safePathname = decodeURIComponent(urlObj.pathname).replace(/\\+/g, '/');
  } catch (err) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  // 只允许访问 files 目录
  const absPath = path.join(FILES_DIR, safePathname);
  if (!isInsideDir(FILES_DIR, absPath)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/upload') {
    // 上传接口：/upload?dir=xxx
    let rawDir = urlObj.searchParams.get('dir') || '/';
    try {
      rawDir = decodeURIComponent(rawDir).replace(/\\+/g, '/');
    } catch (err) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const uploadDir = path.join(FILES_DIR, rawDir);
    if (!isInsideDir(FILES_DIR, uploadDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    // 校验最近已存在祖先目录的真实路径，防止符号链接/目录联接穿越
    const ancestor = getNearestExistingDir(uploadDir);
    try {
      const realAncestor = fs.realpathSync(ancestor);
      if (!isInsideDir(FILES_REAL_DIR, realAncestor)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const realUploadDir = fs.realpathSync(uploadDir);
      if (!isInsideDir(FILES_REAL_DIR, realUploadDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
    } catch (err) {
      res.writeHead(400);
      res.end('Invalid upload directory');
      return;
    }

    let filename;
    try {
      filename = decodeURIComponent(req.headers['x-filename'] || 'upload.bin');
    } catch (err) {
      res.writeHead(400);
      res.end('Invalid filename');
      return;
    }
    filename = filename.replace(/#/g, '_');
    const baseName = path.basename(filename);
    if (!baseName || baseName === '.' || baseName === '..' || baseName.includes('\0')) {
      res.writeHead(400);
      res.end('Invalid filename');
      return;
    }

    const filePath = path.join(uploadDir, baseName);
    if (!isInsideDir(FILES_DIR, filePath)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    // 若目标文件已存在且为符号链接，校验其真实目标仍在 files 目录内
    let isSymlink = false;
    try {
      isSymlink = fs.lstatSync(filePath).isSymbolicLink();
    } catch (err) {
      if (err.code !== 'ENOENT') {
        res.writeHead(500);
        res.end('Upload error');
        return;
      }
    }
    if (isSymlink) {
      try {
        const realTarget = fs.realpathSync(filePath);
        if (!isInsideDir(FILES_REAL_DIR, realTarget)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
      } catch (err) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
    }

    const fileStream = fs.createWriteStream(filePath);
    let settled = false;

    const cleanupStreams = () => {
      req.unpipe(fileStream);
      fileStream.destroy();
    };

    const failUpload = (statusCode, message) => {
      if (settled) return;
      settled = true;
      cleanupStreams();
      if (!req.complete) {
        req.resume();
      }
      if (!res.headersSent) {
        res.writeHead(statusCode);
        res.end(message);
      }
    };

    fileStream.on('finish', () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, filename: baseName }));
      }
    });

    fileStream.on('error', () => {
      failUpload(500, 'Upload error');
    });

    req.on('error', () => {
      failUpload(500, 'Upload error');
    });

    req.on('aborted', () => {
      if (settled) return;
      settled = true;
      cleanupStreams();
    });

    req.pipe(fileStream);
    return;
  }

  // 拦截 serve-handler 目录页面，注入拖拽上传脚本
  const _end = res.end;
  let injected = false;
  res.end = function (chunk, encoding, cb) {
    if (!injected && res.getHeader('Content-Type') && res.getHeader('Content-Type').includes('text/html') && chunk) {
      let html = chunk instanceof Buffer ? chunk.toString('utf8') : chunk;
      if (/<\/body>/.test(html)) {
        if (/<\/head>/.test(html)) {
          html = html.replace(/<\/head>/, '<meta name="color-scheme" content="light dark"></head>');
        }
        html = html.replace(/<\/body>/, `
<style>
  :root {
    color-scheme: light dark;
  }
  #upload-toast-container {
    position: fixed;
    top: 20px;
    right: 20px;
    z-index: 10000;
    display: flex;
    flex-direction: column;
    gap: 10px;
    pointer-events: none;
  }
  .upload-toast {
    width: 300px;
    background: #fff;
    border-radius: 8px;
    box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    overflow: hidden;
    position: relative;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px;
    color: #333;
    opacity: 0;
    transform: translateY(-10px);
    transition: all 0.3s ease;
    pointer-events: auto;
  }
  .upload-toast.show {
    opacity: 1;
    transform: translateY(0);
  }
  .upload-toast-content {
    padding: 12px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .upload-filename {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
    margin-right: 10px;
  }
  .upload-status-icon {
    width: 20px;
    height: 20px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: bold;
  }
  .upload-progress-bar {
    position: absolute;
    bottom: 0;
    left: 0;
    height: 3px;
    background: #0076ff;
    width: 0%;
    transition: width 0.2s linear;
  }
  .upload-toast.success .upload-progress-bar { background: #28a745; }
  .upload-toast.error .upload-progress-bar { background: #dc3545; }
  .status-success { color: #28a745; }
  .status-error { color: #dc3545; }
  #upload-mask {
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    z-index: 9999;
    display: none;
    align-items: center;
    justify-content: center;
    background: rgba(0,180,255,0.15);
    color: #0076ff;
    font-size: 2em;
    pointer-events: none;
    transition: opacity 0.2s;
  }

  @media (prefers-color-scheme: dark) {
    body {
      background: #121212;
      color: #e5e5e5;
    }
    h1, header h1 a {
      color: #e5e5e5;
    }
    header a {
      color: #4da3ff;
    }
    ul a {
      color: #e5e5e5;
    }
    ul a:hover {
      color: #ffffff;
    }
    ul a::before {
      filter: invert(0.9);
    }
    ::selection {
      background-color: #264f78;
      color: #ffffff;
    }
    ::-moz-selection {
      background-color: #264f78;
      color: #ffffff;
    }
    .upload-toast {
      background: #1e1e1e;
      color: #e5e5e5;
      box-shadow: 0 4px 12px rgba(0,0,0,0.5);
      border: 1px solid #333;
    }
    .upload-progress-bar {
      background: #4da3ff;
    }
    .upload-toast.success .upload-progress-bar { background: #3fb950; }
    .upload-toast.error .upload-progress-bar { background: #f85149; }
    .status-success { color: #3fb950; }
    .status-error { color: #f85149; }
    #upload-mask {
      background: rgba(0,140,255,0.22);
      color: #60a5fa;
    }
  }

  @media (max-width: 600px) {
    #upload-toast-container {
      top: 10px;
      left: 10px;
      right: 10px;
      width: auto;
    }
    .upload-toast {
      width: 100%;
    }
  }
</style>
<script>
(function(){
  // 创建容器
  const container = document.createElement('div');
  container.id = 'upload-toast-container';
  document.body.appendChild(container);

  function createUploadToast(filename) {
    const toast = document.createElement('div');
    toast.className = 'upload-toast';
    toast.innerHTML = \`
      <div class="upload-toast-content">
        <span class="upload-filename">\${filename}</span>
        <span class="upload-status-icon"></span>
      </div>
      <div class="upload-progress-bar"></div>
    \`;
    container.appendChild(toast);
    // Trigger reflow
    toast.offsetHeight; 
    toast.classList.add('show');

    const progressBar = toast.querySelector('.upload-progress-bar');
    const statusIcon = toast.querySelector('.upload-status-icon');

    return {
      updateProgress: (percent) => {
        progressBar.style.width = percent + '%';
      },
      success: () => {
        progressBar.style.width = '100%';
        toast.classList.add('success');
        statusIcon.innerHTML = '<span class="status-success">✓</span>';
        setTimeout(() => removeToast(toast), 3000);
      },
      error: () => {
        toast.classList.add('error');
        statusIcon.innerHTML = '<span class="status-error">✕</span>';
        setTimeout(() => removeToast(toast), 5000);
      }
    };
  }

  function removeToast(toast) {
    toast.classList.remove('show');
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 300);
  }

  // 拖拽上传全屏遮罩和交互
  let mask = document.createElement('div');
  mask.id = 'upload-mask';
  mask.textContent = '松开文件以上传';
  document.body.appendChild(mask);
  let dragCount = 0;
  function showMask() { mask.style.display = 'flex'; mask.style.opacity = '1'; }
  function hideMask() { mask.style.opacity = '0'; setTimeout(()=>{mask.style.display='none';},200); }
  let activeUploads = 0;
  let hasAnySuccess = false;
  let reloadTimer = null;

  function finishUpload(succeeded) {
    if (succeeded) {
      hasAnySuccess = true;
    }
    activeUploads--;
    if (activeUploads === 0 && hasAnySuccess) {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        location.reload();
      }, 1500);
    }
  }

  window.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragenter', e => { e.preventDefault(); dragCount++; showMask(); });
  window.addEventListener('dragleave', e => { e.preventDefault(); dragCount--; if(dragCount<=0) { hideMask(); dragCount=0; } });
  window.addEventListener('drop', e => {
    e.preventDefault(); dragCount=0; hideMask();
    const files = e.dataTransfer.files;
    if (!files.length) return;
    let dir = location.pathname;
    if(!dir.endsWith('/')) dir = dir.substring(0, dir.lastIndexOf('/')+1);
    
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    activeUploads += files.length;

    for (const file of files) {
      const toast = createUploadToast(file.name);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload?dir=' + encodeURIComponent(dir));
      xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
      
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const percent = (e.loaded / e.total) * 100;
          toast.updateProgress(percent);
        }
      };

      xhr.onload = () => { 
        if(xhr.status===200) {
          toast.success();
          finishUpload(true);
        } else {
          toast.error();
          finishUpload(false);
        }
      };
      xhr.onerror = () => {
        toast.error();
        finishUpload(false);
      };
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
