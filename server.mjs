import { createServer } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { cleanFicha, filmSuggestion, openTmdb } from './tmdb.mjs';
import { openAccounts } from './contas.mjs';
import { createQualityService } from './qualidade.mjs';

const app = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.SALA_PORT || 8787);
const configuredFolder = path.resolve(process.env.SALA_FILMES || path.join(app, 'Filmes'));
if (!process.env.SALA_FILMES) await mkdir(configuredFolder, { recursive: true });
const folder = await realpath(configuredFolder);
const root = path.join(app, 'public');
const stateFile = path.resolve(process.env.SALA_ESTADO || path.join(app, 'estado.json'));
const authFile = path.resolve(process.env.SALA_ACESSO || path.join(app, 'acesso.local.json'));
const tmdb = await openTmdb(path.resolve(process.env.SALA_TMDB || path.join(app, 'tmdb.local.json')));
const hlsCache = path.resolve(process.env.SALA_HLS_CACHE || path.join(app, 'hls-cache'));
const quality = createQualityService({
  ffmpeg: process.env.SALA_FFMPEG || path.join(app, 'tools', 'ffmpeg.exe'),
  ffprobe: process.env.SALA_FFPROBE || path.join(app, 'tools', 'ffprobe.exe'),
  cache: hlsCache, gpu: process.env.SALA_GPU !== '0',
});
const coversFolder = path.resolve(process.env.SALA_CAPAS || path.join(app, 'fichas-capas'));
const auth = JSON.parse(await readFile(authFile, 'utf8'));
if (!/^[a-f0-9]{32}$/.test(auth.salt) || !/^[a-f0-9]{64}$/.test(auth.hash) || !/^[a-f0-9]{64}$/.test(auth.key)) {
  throw new Error('O arquivo de acesso tem um formato inválido.');
}
const accounts = await openAccounts(path.resolve(process.env.SALA_CONTAS || path.join(app, 'contas.local.json')), auth);
const sessionSeconds = 7 * 24 * 60 * 60;
const attempts = new Map();
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.vtt': 'text/vtt; charset=utf-8',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.ts': 'video/mp2t', '.txt': 'text/plain; charset=utf-8',
};
const extension = (file) => path.extname(file).toLowerCase();
const isVideo = (file) => ['.mp4', '.m4v', '.webm', '.mov'].includes(extension(file));
const filmId = (relative) => createHash('sha256').update(relative).digest('base64url').slice(0, 24);
const uploadLimit = 30 * 1024 ** 3;
const baseHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://image.tmdb.org; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function respond(res, code, value) {
  res.writeHead(code, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function sendPlaylist(req, res, playlist) {
  res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/vnd.apple.mpegurl',
    'Content-Length': Buffer.byteLength(playlist), 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : playlist);
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function inside(base, candidate) {
  const relative = path.relative(base, candidate);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

let movies = new Map();
let scannedAt = 0;
let scanTask;
async function scan(dir, result) {
  const listing = await readdir(dir, { withFileTypes: true });
  const names = new Map(listing.filter((entry) => entry.isFile()).map((entry) => [entry.name.toLowerCase(), entry.name]));
  for (const entry of listing) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const resolved = await realpath(full);
      if (resolved === full && inside(folder, resolved)) await scan(full, result);
    }
    if (!entry.isFile() || !isVideo(entry.name)) continue;
    const relative = path.relative(folder, full);
    const id = filmId(relative);
    const stem = path.basename(entry.name, path.extname(entry.name));
    const year = stem.match(/\s*\(((?:19|20)\d{2})\)$/);
    const title = (year ? stem.slice(0, year.index) : stem).replace(/[._]+/g, ' ').trim() || stem;
    const parents = path.dirname(relative).split(path.sep);
    const series = /^(series|séries)$/i.test(parents[0]);
    const poster = ['jpg', 'jpeg', 'png', 'webp'].map((ext) => names.get(stem.toLowerCase() + '.' + ext)).find(Boolean);
    const subtitle = names.get(stem.toLowerCase() + '.vtt') || names.get(stem.toLowerCase() + '.pt.vtt');
    const { size, mtimeMs } = await stat(full);
    result.set(id, {
      id, file: full, title, year: year?.[1], group: series && parents.length > 1 ? parents.slice(1).join(' / ') : '',
      series, format: extension(entry.name).slice(1).toUpperCase(), size, added: mtimeMs,
      poster: poster && path.join(dir, poster), subtitle: subtitle && path.join(dir, subtitle),
    });
  }
}

async function catalog() {
  if (Date.now() - scannedAt < 1500) return movies;
  scanTask ??= (async () => {
    const items = new Map();
    await scan(folder, items);
    movies = items;
    scannedAt = Date.now();
    return items;
  })().finally(() => { scanTask = undefined; });
  return scanTask;
}

let state;
try { state = JSON.parse(await readFile(stateFile, 'utf8')); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  state = {};
}
let writeQueue = Promise.resolve();
function personalState(saved, account) {
  if (saved.accounts && Object.hasOwn(saved.accounts, account.username)) return saved.accounts[account.username];
  if (account.role !== 'admin') return {};
  const { favorite, position, duration, watchedAt } = saved;
  return { favorite, position, duration, watchedAt };
}

function saveState(id, changes, account) {
  const operation = writeQueue.then(async () => {
    const saved = state[id] || {};
    const updated = account ? { ...personalState(saved, account), ...changes } : undefined;
    const nextEntry = account ? { ...saved, accounts: { ...saved.accounts, [account.username]: updated } } : { ...saved, ...changes };
    const next = { ...state, [id]: nextEntry };
    const temporary = stateFile + '.tmp';
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
    await rename(temporary, stateFile);
    state = next;
    return account ? updated : nextEntry;
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function itemView({ file, poster, subtitle, ...item }, account) {
  const saved = state[item.id] || {};
  const ficha = saved.ficha;
  const { favorite, position, duration, watchedAt } = personalState(saved, account);
  return {
    ...item, favorite, position, duration, watchedAt,
    sourceTitle: item.title, title: ficha?.title || item.title, year: ficha?.year || item.year,
    group: ficha?.seriesTitle || item.group, subtitle: Boolean(subtitle),
    poster: Boolean(saved.localCover || poster), ficha, localCover: Boolean(saved.localCover), suggestion: filmSuggestion(item),
  };
}

function verifyOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (!['same-origin', undefined].includes(site)) fail(403, 'Origem não permitida.');
  const origin = req.headers.origin;
  // A form submitted from a same-origin page may carry an opaque Origin
  // when the browser applies a referrer policy to the navigation.
  if (origin === 'null' && site === 'same-origin') return;
  if (origin && origin !== 'http://' + req.headers.host && origin !== 'https://' + req.headers.host) {
    fail(403, 'Origem não permitida.');
  }
}

function localConfiguration(req) {
  return /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(req.headers.host || '') &&
    !req.headers.forwarded && !Object.keys(req.headers).some((key) => key.startsWith('x-forwarded-'));
}

async function readLimited(req, limit) {
  if (Number(req.headers['content-length']) > limit) fail(413, 'Solicitação muito grande.');
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) fail(413, 'Solicitação muito grande.');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function readForm(req, limit = 16000) {
  const raw = await readLimited(req, limit);
  try {
    const body = JSON.parse(raw.toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  fail(400, 'Solicitação inválida.');
}

async function saveCover(req, id) {
  const image = await readLimited(req, 8 * 1024 ** 2);
  let kind;
  if (image.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) kind = '.jpg';
  else if (image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) kind = '.png';
  else if (image.subarray(0, 4).toString() === 'RIFF' && image.subarray(8, 12).toString() === 'WEBP') kind = '.webp';
  if (!kind) fail(400, 'A capa deve ser JPG, PNG ou WebP.');
  await mkdir(coversFolder, { recursive: true });
  const file = path.join(coversFolder, id + kind);
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, image, { flag: 'wx' });
  await rename(temporary, file);
  await saveState(id, { localCover: kind });
}

function sign(value) {
  return createHmac('sha256', Buffer.from(auth.key, 'hex')).update(value).digest('base64url');
}

function authenticated(req) {
  const cookie = (req.headers.cookie || '').split('; ').find((value) => value.startsWith('sala_sessao='));
  const match = /^sala_sessao=(\d+)\.([a-z0-9_-]{3,32})\.([A-Za-z0-9_-]{43})$/.exec(cookie || '');
  if (!match || Number(match[1]) < Date.now() / 1000) return undefined;
  const [, expires, username, signature] = match;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(expires + '.' + username)))) return undefined;
  return accounts.current(username);
}

function requireAdmin(account) {
  if (account?.role !== 'admin') fail(403, 'Somente a conta administradora pode fazer isso.');
}

function sessionHeader(req, value, age) {
  const local = req.headers['x-forwarded-proto'] !== 'https' &&
    /^localhost(?::\d+)?$|^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host || '');
  return 'sala_sessao=' + value + '; Max-Age=' + age + '; Path=/; HttpOnly; SameSite=Lax' + (local ? '' : '; Secure');
}

async function login(req, res) {
  verifyOrigin(req);
  const now = Date.now();
  for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
  const remote = (req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').at(-1).trim().slice(0, 64);
  const last = attempts.get(remote) || { count: 0, until: now + 60_000 };
  if (last.count >= 9 || (attempts.size >= 4096 && !attempts.has(remote))) {
    return res.writeHead(303, { ...baseHeaders, Location: '/login?aguarde=1' }).end();
  }
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) fail(400, 'Envio inválido.');
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024) fail(413, 'Solicitação muito grande.');
  }
  const fields = new URLSearchParams(body);
  const quota = attempts.get(remote) || last;
  if (quota.count >= 9) return res.writeHead(303, { ...baseHeaders, Location: '/login?aguarde=1' }).end();
  attempts.set(remote, { ...quota, count: quota.count + 1 });
  const account = await accounts.authenticate(fields.get('usuario'), fields.get('senha'));
  if (!account) {
    return res.writeHead(303, { ...baseHeaders, Location: '/login?senha=1' }).end();
  }
  attempts.delete(remote);
  const session = Math.floor(now / 1000) + sessionSeconds + '.' + account.username;
  res.writeHead(303, { ...baseHeaders, Location: '/', 'Cache-Control': 'no-store',
    'Set-Cookie': sessionHeader(req, session + '.' + sign(session), sessionSeconds) }).end();
}

async function receiveUpload(req) {
  let name;
  try { name = decodeURIComponent(req.headers['x-film-name'] || ''); }
  catch { fail(400, 'Nome de arquivo inválido.'); }
  const invalid = !name || name.length > 200 || name.startsWith('.') || name !== name.trim() ||
    /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\./i.test(name);
  if (invalid || !isVideo(name)) fail(400, 'Escolha um arquivo MP4, M4V, WebM ou MOV com nome válido.');
  if (Number(req.headers['content-length']) > uploadLimit) fail(413, 'O limite é de 30 GiB por vídeo.');
  const temporary = path.join(folder, '.sala-' + randomUUID() + '.upload');
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > uploadLimit) return callback(Object.assign(new Error('O limite é de 30 GiB por vídeo.'), { status: 413 }));
      callback(null, chunk);
    },
  });
  try {
    await pipeline(req, limit, createWriteStream(temporary, { flags: 'wx' }));
    if (!bytes) fail(400, 'O vídeo está vazio.');
    try { await link(temporary, path.join(folder, name)); }
    catch (error) {
      if (error.code === 'EEXIST') fail(409, 'Já existe um arquivo com esse nome na pasta Filmes.');
      if (['ENOTSUP', 'EPERM', 'EXDEV'].includes(error.code)) fail(400, 'Use uma pasta em um volume NTFS para enviar arquivos pelo site.');
      throw error;
    }
    if (scanTask) await scanTask;
    scannedAt = 0;
    return filmId(name);
  } finally {
    await rm(temporary, { force: true }).catch(console.error);
  }
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && start <= end ? { start, end } : null;
}

async function sendFile(req, res, name, base, allowRange) {
  if (typeof name !== 'string' || !inside(base, await realpath(name))) fail(404, 'Arquivo indisponível.');
  const file = await open(name, 'r');
  try {
    const { size, mtime } = await file.stat();
    const headers = {
      ...baseHeaders, 'Content-Type': mime[extension(name)], 'Cache-Control': 'no-store',
      'Last-Modified': mtime.toUTCString(), 'Content-Length': size,
    };
    let range;
    if (allowRange) {
      headers['Accept-Ranges'] = 'bytes';
      if (req.headers.range && (!req.headers['if-range'] || req.headers['if-range'] === headers['Last-Modified'])) {
        range = byteRange(req.headers.range, size);
        if (!range) {
          res.writeHead(416, { ...headers, 'Content-Length': 0, 'Content-Range': 'bytes */' + size }).end();
          return;
        }
        headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
        headers['Content-Length'] = range.end - range.start + 1;
      }
    }
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream({ ...range, autoClose: false }), res);
  } finally {
    await file.close();
  }
}

const server = createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname === '/login' && req.method === 'POST') return await login(req, res);
    if (pathname === '/sair' && req.method === 'POST') {
      verifyOrigin(req);
      return res.writeHead(303, { ...baseHeaders, Location: '/login', 'Cache-Control': 'no-store',
        'Set-Cookie': sessionHeader(req, '', 0) }).end();
    }
    if (['GET', 'HEAD'].includes(req.method) && pathname === '/login') {
      return await sendFile(req, res, path.join(root, 'login.html'), root, false);
    }
    const publicAsset = /^\/(?:styles\.css|login\.js|assets\/[\w.-]+)$/.test(pathname);
    const account = authenticated(req);
    if (!publicAsset && !account) {
      if (pathname === '/' || pathname === '/index.html') {
        return res.writeHead(303, { ...baseHeaders, Location: '/login', 'Cache-Control': 'no-store' }).end();
      }
      return respond(res, 401, { error: 'Entre na Sala Particular para continuar.' });
    }
    if (req.method === 'GET' && pathname === '/api/conta') return respond(res, 200, account);
    const qualities = /^\/api\/qualidades\/([a-zA-Z0-9_-]{24})$/.exec(pathname);
    if (qualities && req.method === 'GET') {
      const item = (await catalog()).get(qualities[1]);
      if (!item) fail(404, 'Vídeo indisponível.');
      const { duration, variants } = await quality.inspect(item);
      return respond(res, 200, { duration, variants: variants.map(({ height }) => height) });
    }
    const stream = /^\/hls\/([a-zA-Z0-9_-]{24})\/(master\.m3u8|(\d{2,4})\.m3u8|(\d{2,4})\/(\d{1,6})\.ts)$/.exec(pathname);
    if (stream && ['GET', 'HEAD'].includes(req.method)) {
      const [, id, resource, level, segmentQuality, index] = stream;
      const item = (await catalog()).get(id);
      if (!item) fail(404, 'Vídeo indisponível.');
      const media = await quality.inspect(item);
      if (resource === 'master.m3u8') return sendPlaylist(req, res, quality.master(media));
      if (level) return sendPlaylist(req, res, quality.variant(media, level));
      const file = await quality.segment(item, media, segmentQuality, Number(index));
      return await sendFile(req, res, file, hlsCache, true);
    }
    if (pathname === '/api/contas') {
      requireAdmin(account);
      if (req.method === 'GET') return respond(res, 200, accounts.list());
      if (req.method === 'POST') {
        verifyOrigin(req);
        return respond(res, 201, await accounts.create(await readForm(req, 2048)));
      }
      fail(405, 'Método indisponível.');
    }
    if (req.method === 'POST' && pathname === '/api/upload') {
      requireAdmin(account);
      verifyOrigin(req);
      const id = await receiveUpload(req);
      return respond(res, 201, { ok: true, id });
    }
    if (req.method === 'GET' && pathname === '/api/tmdb/status') {
      return respond(res, 200, { configured: tmdb.configured(), local: account.role === 'admin' && localConfiguration(req) });
    }
    if (req.method === 'POST' && pathname === '/api/tmdb/config') {
      requireAdmin(account);
      verifyOrigin(req);
      if (!localConfiguration(req)) fail(403, 'Abra a Sala localmente neste PC para configurar a chave.');
      const { token } = await readForm(req, 2400);
      await tmdb.configure(token);
      return respond(res, 200, { configured: true });
    }
    const fichaRoute = /^\/api\/(tmdb-busca|tmdb-importar|ficha|ficha-capa)\/([a-zA-Z0-9_-]{24})$/.exec(pathname);
    if (fichaRoute) {
      requireAdmin(account);
      const [, action, id] = fichaRoute;
      const item = (await catalog()).get(id);
      if (!item) fail(404, 'Vídeo indisponível.');
      if (action === 'tmdb-busca' && req.method === 'GET') return respond(res, 200, await tmdb.search(item, searchParams));
      if (req.method !== 'POST') fail(405, 'Método indisponível.');
      verifyOrigin(req);
      if (action === 'ficha-capa') {
        await saveCover(req, id);
        return respond(res, 200, itemView(item, account));
      }
      const data = await readForm(req);
      if (action === 'tmdb-importar') {
        if (!Number.isSafeInteger(data.tmdbId) || data.tmdbId < 1) fail(400, 'Identificador inválido.');
        const ficha = await tmdb.details(item, data.tmdbId);
        await saveState(id, { ficha });
      } else if (action === 'ficha') {
        const ficha = cleanFicha(data, state[id]?.ficha);
        await saveState(id, data.removeLocalCover === true ? { ficha, localCover: null } : { ficha });
      }
      return respond(res, 200, itemView(item, account));
    }
    const itemRoute = /^\/(video|poster|legenda|estado)\/([a-zA-Z0-9_-]{24})$/.exec(pathname);
    if (itemRoute) {
      const [, kind, id] = itemRoute;
      const item = (await catalog()).get(id);
      if (!item) fail(404, 'Vídeo indisponível.');
      if (kind === 'estado' && req.method === 'POST') {
        verifyOrigin(req);
        req.setEncoding('utf8');
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 2048) fail(413, 'Solicitação muito grande.');
        }
        let data;
        try { data = JSON.parse(body) || {}; } catch { fail(400, 'Solicitação inválida.'); }
        const edits = {};
        if (typeof data.favorite === 'boolean') edits.favorite = data.favorite;
        if (Number.isFinite(data.position) && data.position >= 0 && Number.isFinite(data.duration) && data.duration > 0) {
          edits.position = Math.min(data.position, data.duration);
          edits.duration = data.duration;
          edits.watchedAt = Date.now();
        }
        if (!Object.keys(edits).length) fail(400, 'Solicitação inválida.');
        return respond(res, 200, await saveState(id, edits, account));
      }
      if (kind !== 'estado' && ['GET', 'HEAD'].includes(req.method)) {
        const custom = state[id]?.localCover;
        if (kind === 'poster' && ['.jpg', '.png', '.webp'].includes(custom)) {
          return await sendFile(req, res, path.join(coversFolder, id + custom), coversFolder, false);
        }
        return await sendFile(req, res, { video: item.file, poster: item.poster, legenda: item.subtitle }[kind], folder, kind === 'video');
      }
    }
    if (req.method === 'GET' && pathname === '/api/biblioteca') {
      const list = [...(await catalog()).values()].map((item) => itemView(item, account));
      return respond(res, 200, list.sort((a, b) => b.added - a.added || a.title.localeCompare(b.title, 'pt-BR')));
    }
    if (['GET', 'HEAD'].includes(req.method) && (publicAsset || /^\/(?:index\.html|app\.js)?$/.test(pathname))) {
      return await sendFile(req, res, path.join(root, pathname === '/' ? 'index.html' : pathname.slice(1)), root, false);
    }
    fail(404, 'Página indisponível.');
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    if (error.status === 403 && req.method === 'POST' && ['/login', '/sair'].includes(req.url)) {
      return res.writeHead(303, { ...baseHeaders, Location: '/login?origem=1', 'Cache-Control': 'no-store' }).end();
    }
    if (error.code === 'ENOENT') return respond(res, 404, { error: 'Arquivo indisponível.' });
    if (!error.status) console.error(error);
    respond(res, error.status || 500, { error: error.status ? error.message : 'Erro ao acessar a biblioteca.' });
  }
});
server.requestTimeout = 0;
server.setTimeout(120_000);
server.listen(port, '127.0.0.1', () => console.log('Sala em http://127.0.0.1:' + server.address().port));
