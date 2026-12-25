import crypto from 'node:crypto';

const SESSION_COOKIE = 'manager_session';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60;

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(value => value.trim()).filter(Boolean).map(value => {
    const separator = value.indexOf('=');
    if (separator < 0) return [value, ''];
    const encoded = value.slice(separator + 1);
    try { return [value.slice(0, separator), decodeURIComponent(encoded)]; }
    catch { return [value.slice(0, separator), encoded]; }
  }));
}

function sessionSignature(password, expiresAt) {
  return crypto.createHmac('sha256', String(password)).update(`session:${expiresAt}`).digest('base64url');
}

function createSession(password) {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  return `${expiresAt}.${sessionSignature(password, expiresAt)}`;
}

function validSession(token, password) {
  const [expiresAt, signature, ...rest] = String(token || '').split('.');
  if (rest.length || !/^\d+$/.test(expiresAt) || Number(expiresAt) <= Date.now() / 1000) return false;
  return safeEqual(signature, sessionSignature(password, expiresAt));
}

function sessionCookie(req, value, maxAge) {
  const secure = req.secure ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export function passwordAuth(options = {}) {
  const enabled = Boolean(options.enabled);
  const password = String(options.password || '');
  const authenticated = req => !enabled || validSession(parseCookies(req.headers.cookie)[SESSION_COOKIE], password);

  return {
    status(req, res) {
      res.set('Cache-Control', 'no-store').json({ authenticated: authenticated(req), enabled });
    },
    login(req, res) {
      if (!enabled) return res.status(204).end();
      if (!password || !safeEqual(req.body?.password, password)) return res.status(401).json({ error: '密码错误' });
      res.set('Set-Cookie', sessionCookie(req, createSession(password), SESSION_MAX_AGE)).status(204).end();
    },
    logout(req, res) {
      res.set('Set-Cookie', sessionCookie(req, '', 0)).status(204).end();
    },
    require(req, res, next) {
      if (authenticated(req)) return next();
      res.status(401).json({ error: '请先登录' });
    }
  };
}

export function errorMiddleware(error, req, res, next) {
  if (res.headersSent) return next(error);
  const message = error.type === 'entity.parse.failed' ? '请求 JSON 格式无效'
    : error instanceof URIError ? '路径编码无效' : error.message || '服务器错误';
  console.error(`[${new Date().toISOString()}] ${message}`);
  res.status(error instanceof URIError ? 400 : error.status || 500).json({ error: message });
}
