const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

(async () => {
  try {
    const port = process.env.PORT ? Number(process.env.PORT) : await getFreePort();
    if (!port || Number.isNaN(port)) throw new Error('Invalid port selected');

    const backendUrl = `http://localhost:${port}`;
    console.log(`Starting backend on port ${port}...`);
    console.log(`Backend API available at: ${backendUrl}`);
    console.log('Open your frontend and use this backend URL for API calls.');
    const backendDir = path.join(__dirname, 'backend');
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'dev'], {
      cwd: backendDir,
      env: { ...process.env, PORT: String(port) },
      stdio: 'inherit',
    });

    child.on('exit', (code) => {
      process.exit(code);
    });
  } catch (err) {
    console.error('Failed to start backend:', err.message || err);
    process.exit(1);
  }
})();
