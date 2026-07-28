const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, exec } = require('child_process');

const workspaceRoot = __dirname;
const backendDir = path.join(workspaceRoot, 'backend', 'backend');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function serveStatic(req, res) {
  const rawPath = req.url ? req.url.split('?')[0] : '/';
  const decodedPath = decodeURIComponent(rawPath);
  const cleaned = decodedPath === '/' ? '' : decodedPath.replace(/^\/+/, '');

  let filePath;
  if (cleaned === '' || cleaned === 'index.html' || cleaned.startsWith('landing/')) {
    const landingPath = cleaned === '' ? 'index.html' : cleaned.replace(/^landing\//, '');
    filePath = path.join(workspaceRoot, 'landing', landingPath);
  } else if (cleaned === 'dashboard' || cleaned === 'app') {
    filePath = path.join(workspaceRoot, 'app', 'dashboard.html');
  } else if (cleaned === 'settings') {
    filePath = path.join(workspaceRoot, 'app', 'settings.html');
  } else if (cleaned === 'admin') {
    filePath = path.join(workspaceRoot, 'app', 'admin.html');
  } else if (cleaned === 'reset') {
    filePath = path.join(workspaceRoot, 'landing', 'reset.html');
  } else if (cleaned === 'docs') {
    filePath = path.join(workspaceRoot, 'landing', 'docs.html');
  } else if (cleaned.startsWith('app/')) {
    filePath = path.join(workspaceRoot, cleaned);
  } else if (cleaned.startsWith('img/') || cleaned.startsWith('css/') || cleaned.startsWith('js/')) {
    filePath = path.join(workspaceRoot, cleaned);
  } else {
    // fallback to landing if the request is not a backend API call
    filePath = path.join(workspaceRoot, 'landing', cleaned);
  }

  if (!filePath.startsWith(workspaceRoot)) {
    res.writeHead(400);
    return res.end('Bad request');
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(workspaceRoot, 'landing', 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
  };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

function proxyToBackend(req, res, backendPort) {
  const backendUrl = new URL(`http://127.0.0.1:${backendPort}${req.url}`);
  const client = backendUrl.protocol === 'https:' ? https : http;
  const options = {
    method: req.method,
    headers: { ...req.headers },
  };
  const proxyReq = client.request(backendUrl, options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });
  req.pipe(proxyReq, { end: true });
  proxyReq.on('error', (err) => {
    res.writeHead(502);
    res.end(`Backend proxy error: ${err.message}`);
  });
}

function openSystemBrowser(url) {
  let cmd;
  if (process.platform === 'win32') {
    cmd = `start "" "${url}"`;
  } else if (process.platform === 'darwin') {
    cmd = `open "${url}"`;
  } else {
    cmd = `xdg-open "${url}"`;
  }
  exec(cmd, (err) => {
    if (err) {
      console.warn('Failed to open browser automatically:', err.message || err);
    }
  });
}

async function startProduction() {
  const app = require(path.join(backendDir, 'server.js'));
  const port = Number(process.env.PORT) || 3000;

  app.use((req, res, next) => {
    if (req.url.startsWith('/api') || req.url.startsWith('/auth')) return next();
    serveStatic(req, res);
  });

  app.listen(port, () => {
    console.log(`AlphaDegen running on port ${port} (single-process)`);
  });
}

async function start() {
  if (process.env.NODE_ENV === 'production') {
    return startProduction();
  }

  try {
    const frontendPort = process.env.FRONTEND_PORT ? Number(process.env.FRONTEND_PORT) : await getFreePort();
    const backendPort = process.env.BACKEND_PORT ? Number(process.env.BACKEND_PORT) : await getFreePort();
    console.log(`Starting backend on port ${backendPort}`);
    console.log(`Starting frontend on port ${frontendPort}`);
    const backendProc = spawn('npm', ['run', 'dev'], {
      cwd: backendDir,
      env: { ...process.env, PORT: String(backendPort) },
      stdio: 'inherit',
      shell: true,
    });
    backendProc.on('exit', (code) => process.exit(code));

    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/auth')) {
        return proxyToBackend(req, res, backendPort);
      }
      serveStatic(req, res);
    });

    server.listen(frontendPort, () => {
      const url = `http://localhost:${frontendPort}`;
      console.log(`Frontend available at ${url}`);
      console.log('API proxying /api requests to backend.');
      openSystemBrowser(url);
    });
  } catch (err) {
    console.error('Failed to start dev environment:', err.message || err);
    process.exit(1);
  }
}

start();
