const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// Inline cookie parser (no extra package needed)
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach(part => {
    const [key, ...val] = part.trim().split('=');
    if (key) req.cookies[key.trim()] = decodeURIComponent(val.join('='));
  });
  next();
});

app.use('/landing', express.static(path.join(__dirname, 'landing')));
app.use('/css', express.static(path.join(__dirname, 'css')));
app.use('/img', express.static(path.join(__dirname, 'img')));
app.use('/js', express.static(path.join(__dirname, 'js')));

const usersFile = path.join(__dirname, 'data', 'users.json');

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(usersFile, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function saveUsers(users) {
  fs.writeFileSync(usersFile, JSON.stringify(users, null, 2), 'utf8');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hashed = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hashed}`;
}

function verifyPassword(password, stored) {
  const [salt, hashed] = stored.split(':');
  const attempt = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(attempt), Buffer.from(hashed));
}

function requireAuth(req, res, next) {
  const token = req.cookies.session;
  if (!token) return res.redirect('/');
  const users = loadUsers();
  const valid = Object.values(users).some(u => u.sessionToken === token);
  if (!valid) return res.redirect('/');
  next();
}

const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'strict',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing', 'index.html'));
});

app.post('/auth/signup', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const users = loadUsers();

  if (users[normalizedEmail]) {
    return res.status(409).json({ message: 'An account with that email already exists.' });
  }

  const sessionToken = crypto.randomBytes(32).toString('hex');
  users[normalizedEmail] = {
    email: normalizedEmail,
    password: hashPassword(password),
    sessionToken,
    createdAt: new Date().toISOString(),
  };
  saveUsers(users);

  res.cookie('session', sessionToken, SESSION_COOKIE_OPTS);
  res.json({ message: 'Account created! Redirecting…', redirect: '/dashboard' });
});

app.post('/auth/signin', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required.' });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const users = loadUsers();
  const user = users[normalizedEmail];

  if (!user || !verifyPassword(password, user.password)) {
    return res.status(401).json({ message: 'Incorrect email or password.' });
  }

  // Rotate session token on every login
  user.sessionToken = crypto.randomBytes(32).toString('hex');
  saveUsers(users);

  res.cookie('session', user.sessionToken, SESSION_COOKIE_OPTS);
  res.json({ message: 'Signed in! Redirecting…', redirect: '/dashboard' });
});

app.post('/auth/signout', (req, res) => {
  const token = req.cookies.session;
  if (token) {
    const users = loadUsers();
    const user = Object.values(users).find(u => u.sessionToken === token);
    if (user) {
      delete user.sessionToken;
      saveUsers(users);
    }
  }
  res.clearCookie('session');
  res.json({ message: 'Signed out.' });
});

// Protected dashboard route
app.get('/dashboard', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'app', 'dashboard.html'));
});

// Serve app assets only for authenticated users
app.use('/app', requireAuth, express.static(path.join(__dirname, 'app')));

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
