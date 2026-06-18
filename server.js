const express = require('express');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use('/landing', express.static(path.join(__dirname, 'landing')));
app.use('/css', express.static(path.join(__dirname, 'css')));
app.use('/img', express.static(path.join(__dirname, 'img')));
app.use('/js', express.static(path.join(__dirname, 'js')));
app.use('/app', express.static(path.join(__dirname, 'app')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing', 'index.html'));
});

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'app', 'dashboard.html'));
});

app.get('/reset', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing', 'reset.html'));
});

app.get('/docs', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing', 'docs.html'));
});

app.listen(PORT, () => {
  console.log(`Static server running at http://localhost:${PORT}`);
  console.log('Note: auth/API endpoints live in backend/backend/server.js — run via `npm run dev`.');
});
