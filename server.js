'use strict';
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes, scryptSync, timingSafeEqual, createHash, createDecipheriv } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const path = require('node:path');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(dataDir, 'synaq.sqlite'));
db.exec(`
  PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS tests(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, spec TEXT NOT NULL, template INTEGER NOT NULL, locked INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS attempts(
    id TEXT PRIMARY KEY, test INTEGER NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, name TEXT NOT NULL, grade TEXT NOT NULL, letter TEXT NOT NULL, phone TEXT NOT NULL,
    registered INTEGER NOT NULL, started INTEGER, deadline INTEGER, finished INTEGER, blocked INTEGER DEFAULT 0,
    responses TEXT DEFAULT '{}', events TEXT DEFAULT '[]', retry INTEGER DEFAULT 0, spec TEXT, client TEXT
  );
  CREATE INDEX IF NOT EXISTS attempt_lookup ON attempts(test, identity, registered);
  CREATE TABLE IF NOT EXISTS throttle(key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS test_copy_requests(
    request TEXT PRIMARY KEY, source INTEGER NOT NULL, as_template INTEGER NOT NULL,
    result INTEGER REFERENCES tests(id) ON DELETE SET NULL
  );
`);
const run = (sql, ...args) => db.prepare(sql).run(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const get = key => one('SELECT value FROM settings WHERE key=?', key)?.value;
const set = (key, value) => run('INSERT OR REPLACE INTO settings VALUES (?,?)', key, value);
const token = (size = 32) => randomBytes(size).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const passwordHash = (password, salt = token(16)) => salt + ':' + scryptSync(password, salt, 64).toString('hex');
const setupPath = path.join(dataDir, 'setup-code');
if (!get('password') && !process.env.SETUP_CODE) {
  try { writeFileSync(setupPath, token(16) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

const types = ['single', 'multiple', 'match', 'order', 'text'];
const example = {
  title: 'Функционалдық сауаттылық', subject: 'Математика', grade: '6',
  instructions: 'Мәтін мен кестені оқып, сұраққа жауап беріңіз.', minutes: 15, mode: 'score', open: false,
  questions: [
    { prompt: 'Кітапханаға барлығы неше оқушы келді?', direction: 'Деректерді оқу', type: 'single', points: 1,
      stimulus: 'Күн | Оқушы саны\nДүйсенбі | 12\nСейсенбі | 18', media: 'table', options: ['18', '24', '30'], answer: '3' },
    { prompt: '24 санының бөлгіштерін белгілеңіз.', direction: 'Сандар', type: 'multiple', points: 2,
      options: ['3', '5', '6', '8'], answer: ['1', '3', '4'] }
  ]
};
if (!get('seeded')) {
  run('INSERT INTO tests(code,spec,template) VALUES (?,?,1)', token(4), JSON.stringify(example));
  set('seeded', '1');
}

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
const clean = (value, max = 250) => String(value ?? '').trim().slice(0, max);
const norm = value => clean(value, 2000).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const json = JSON.stringify;
const parse = JSON.parse;
const testRow = id => one('SELECT * FROM tests WHERE id=?', id);
const specOf = row => parse(row.spec);
const bare = spec => ({ ...spec, questions: spec.questions.map(({ answer, ...question }) => question) });
const total = spec => spec.questions.reduce((sum, question) => sum + question.points, 0);
const bbzhmKey = 'template:bbzhm-9-2022-adapted-v1';
const bbzhmMinutes = 135;
const bbzhmTimeMigration = 'migration:bbzhm-9-135-minutes';
const illustrationPath = /^\/bbzhm\/[a-z-]+\.webp$/;

db.exec('BEGIN IMMEDIATE');
try {
  if (!get(bbzhmTimeMigration)) {
    run(`UPDATE tests SET spec=json_set(spec, '$.minutes', ?)
      WHERE id=? AND template=1 AND json_extract(spec, '$.minutes')=45`,
    bbzhmMinutes, Number(get(bbzhmKey) || 0));
    set(bbzhmTimeMigration, '1');
  }
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

function newTestCode() {
  let code;
  do { code = token(4).toUpperCase(); } while (one('SELECT 1 FROM tests WHERE code=?', code));
  return code;
}

function installBbzhm(code) {
  const saved = Number(get(bbzhmKey));
  if (saved && testRow(saved)) return { id: saved };
  const payload = require('./templates/bbzhm-9.json');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hash(code), 'hex'), Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  let data;
  try {
    data = Buffer.concat([decipher.update(Buffer.from(payload.encrypted, 'base64')), decipher.final()]);
  } catch {
    fail(403, 'Үлгіні іске қосу коды қате.');
  }
  const spec = validateSpec({ ...parse(data.toString('utf8')), minutes: bbzhmMinutes, open: false });
  db.exec('BEGIN IMMEDIATE');
  try {
    let id = Number(get(bbzhmKey));
    if (!id || !testRow(id)) {
      id = Number(run('INSERT INTO tests(code,spec,template) VALUES (?,?,1)', newTestCode(), json(spec)).lastInsertRowid);
      set(bbzhmKey, String(id));
    }
    db.exec('COMMIT');
    return { id };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
function copyTest(input) {
  const { id, request } = input;
  const asTemplate = input.template ? 1 : 0;
  if (!Number.isSafeInteger(id) || typeof request !== 'string' || !/^[a-f0-9]{32}$/.test(request)) {
    fail(400, 'Көшіру сұрауы жарамсыз. Бетті жаңартып, қайталап көріңіз.');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = one('SELECT * FROM test_copy_requests WHERE request=?', request);
    let result;
    if (previous) {
      if (previous.source !== id || previous.as_template !== asTemplate) fail(409, 'Бұл сұрау бұрын қолданылған.');
      const row = previous.result && testRow(previous.result);
      if (!row) fail(410, 'Осы сұраумен жасалған тест жойылған.');
      result = { id: row.id, code: row.code };
    } else {
      const source = testRow(id);
      if (!source) fail(404, 'Тест табылмады.');
      const spec = { ...specOf(source), open: false };
      const code = newTestCode();
      const inserted = run('INSERT INTO tests(code,spec,template) VALUES (?,?,?)', code, json(spec), asTemplate);
      result = { id: Number(inserted.lastInsertRowid), code };
      run('INSERT INTO test_copy_requests VALUES (?,?,?,?)', request, id, asTemplate, result.id);
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
function answerMatches(question, value) {
  if (value == null) return false;
  if (question.type === 'text') return question.answer.some(answer => norm(answer) === norm(value));
  if (question.type === 'multiple' && Array.isArray(value)) {
    return json([...new Set(value)].sort()) === json([...question.answer].sort());
  }
  return json(value) === json(question.answer);
}
function score(row) {
  const spec = specOf(row);
  const responses = parse(row.responses);
  const marks = spec.questions.map((question, index) => answerMatches(question, responses[index]) ? question.points : 0);
  return { marks, points: marks.reduce((a, b) => a + b, 0), total: total(spec) };
}
function expire() {
  run('UPDATE attempts SET finished=deadline,blocked=0 WHERE finished IS NULL AND deadline<=?', Date.now());
}
const timer = setInterval(expire, 1000);
timer.unref();

function validateSpec(input) {
  const spec = {
    title: clean(input.title), subject: clean(input.subject, 80), grade: clean(input.grade, 20),
    description: clean(input.description, 400),
    instructions: clean(input.instructions, 3000), minutes: Number(input.minutes), mode: input.mode, open: input.open === true
  };
  if (!spec.title || !Number.isInteger(spec.minutes) || spec.minutes < 1 || spec.minutes > 240 ||
      !['full','score','hidden'].includes(spec.mode) || !Array.isArray(input.questions) ||
      input.questions.length < 1 || input.questions.length > 100) fail(400, 'Тест атауын, 1–240 минут және 1–100 сұрақ енгізіңіз.');
  spec.questions = input.questions.map((item, index) => {
    const error = () => fail(400, `${index + 1}-сұрақтың мәтінін, ұпайын, нұсқаларын және жауап кілтін тексеріңіз.`);
    const q = { prompt: clean(item.prompt, 3000), direction: clean(item.direction, 120), type: item.type,
      points: Number(item.points), stimulus: clean(item.stimulus, 6000),
      media: ['text','table','graph','image'].includes(item.media) ? item.media : 'text',
      options: Array.isArray(item.options) ? item.options.map(value => clean(value, 300)).slice(0, 30) : [],
      right: Array.isArray(item.right) ? item.right.map(value => clean(value, 300)).slice(0, 30) : [],
      answer: item.answer };
    if (!q.prompt || !types.includes(q.type) || !Number.isInteger(q.points) || q.points < 1 || q.points > 100) error();
    if (q.media === 'image' && !illustrationPath.test(q.stimulus) &&
        (!/^https:\/\//i.test(q.stimulus) || !URL.canParse(q.stimulus))) error();
    if (q.media === 'graph' && !q.stimulus.split('\n').every(line => /^[^|]+\|\s*\d+(\.\d+)?\s*$/.test(line))) error();
    if (q.type === 'text') {
      if (!Array.isArray(q.answer) || !q.answer.length || !q.answer.every(value => typeof value === 'string' && norm(value))) error();
      q.answer = q.answer.map(value => clean(value, 2000));
    } else {
      if (q.options.length < 2 || q.options.some(value => !value)) error();
      const ids = Array.from({length: q.type === 'match' ? q.right.length : q.options.length}, (_, i) => String(i + 1));
      if (q.type === 'single') { if (!ids.includes(q.answer)) error(); }
      else if (!Array.isArray(q.answer) || !q.answer.length || q.answer.some(value => !ids.includes(value)) ||
        new Set(q.answer).size !== q.answer.length ||
        (q.type === 'order' && q.answer.length !== q.options.length) ||
        (q.type === 'match' && (q.right.length !== q.options.length || q.right.some(value => !value) || q.answer.length !== q.options.length))) error();
    }
    return q;
  });
  return spec;
}
function limit(key, max, windowMs = 600000) {
  const now = Date.now();
  const row = one('SELECT * FROM throttle WHERE key=?', key);
  if (row && row.until > now && row.count >= max) fail(429, 'Әрекет саны шектен асты. Кейінірек қайталаңыз.');
  if (!row || row.until <= now) run('INSERT OR REPLACE INTO throttle VALUES (?,?,?)', key, 1, now + windowMs);
  else run('UPDATE throttle SET count=count+1 WHERE key=?', key);
}
function cookie(req, name) {
  return (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(name + '='))?.slice(name.length + 1) || '';
}
function issue(req, res, name, value, age) {
  const secure = req.socket.encrypted || process.env.PUBLIC_HTTPS === '1';
  const header = `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', [...(res.getHeader('Set-Cookie') || []), header]);
}
function login(req, res) {
  const key = token();
  run('INSERT INTO sessions VALUES (?,?)', hash(key), Date.now() + 43200000);
  issue(req, res, 'teacher', key, 43200);
}
const teacher = req => Boolean(one('SELECT 1 FROM sessions WHERE token=? AND expires>?', hash(cookie(req, 'teacher')), Date.now()));
function current(req) {
  return one('SELECT * FROM attempts WHERE client=?', hash(cookie(req, 'student')));
}
function view(row) {
  const test = testRow(row.test);
  const spec = row.spec ? specOf(row) : specOf(test);
  const mode = specOf(test).mode;
  const result = row.finished && mode !== 'hidden' ? score(row) : null;
  if (result && mode === 'score') delete result.marks;
  return {
    id: row.id, spec: { ...bare(spec), mode, questions: row.started && !row.finished && !row.blocked ? bare(spec).questions : [] },
    count: spec.questions.length, total: total(spec), started: row.started, deadline: row.deadline, finished: row.finished,
    blocked: !!row.blocked, serverNow: Date.now(), responses: row.finished || row.blocked ? {} : parse(row.responses), result,
    review: row.finished && mode === 'full' ? spec.questions.map(({prompt, type, options, right, answer}, i) =>
      ({prompt, type, options, right, answer, response: parse(row.responses)[i]})) : null
  };
}
function codeCheck(req, input, attempt) {
  const key = 'unlock:' + attempt.id;
  limit(key, 5);
  limit('unlock-ip:' + ip(req), 30);
  if (!equal(get('unlock') || '', clean(input, 64))) fail(403, 'Бұғаттан шығару коды қате.');
  run('DELETE FROM throttle WHERE key=?', key);
}
function ip(req) { return req.socket.remoteAddress || 'local'; }
const eventNames = ['fullscreen', 'visibility', 'blur', 'reload'];

async function api(req, res, url) {
  const route = url.pathname;
  const method = req.method;
  let input = {};
  if (method === 'POST') {
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin && (!URL.canParse(req.headers.origin) || new URL(req.headers.origin).host !== req.headers.host))) fail(403, 'Сұрауға рұқсат жоқ.');
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, 'JSON дерегі қажет.');
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024 * 1024) fail(413, 'Дерек тым үлкен.');
    }
    try { input = parse(body); } catch { fail(400, 'Дерек пішімі қате.'); }
    if (!input || typeof input !== 'object') fail(400, 'Дерек пішімі қате.');
  }
  expire();
  if (route === '/api/status' && method === 'GET') {
    const authenticated = teacher(req);
    return { configured: !!get('password'), teacher: authenticated,
      ...(authenticated ? {bbzhmInstalled: !!testRow(Number(get(bbzhmKey) || 0))} : {}) };
  }
  if (route === '/api/setup' && method === 'POST') {
    if (get('password')) fail(409, 'Орнату аяқталған.');
    limit('setup:' + ip(req), 8);
    const expected = process.env.SETUP_CODE || readFileSync(setupPath, 'utf8').trim();
    if (!expected || !equal(expected, clean(input.code, 256))) fail(403, 'Орнату коды қате.');
    if (typeof input.password !== 'string' || input.password.length < 12 || input.password.length > 128 ||
        !/^[a-zA-Z0-9-]{6,32}$/.test(input.unlock || '') || input.password === input.unlock) fail(400, 'Құпиясөз 12–128 таңба, бөлек код 6–32 латын әрпі, сан немесе дефис болсын.');
    set('password', passwordHash(input.password));
    set('unlock', input.unlock);
    rmSync(setupPath, { force: true });
    login(req, res);
    return {};
  }
  if (route === '/api/login' && method === 'POST') {
    limit('login:' + ip(req), 10);
    const saved = get('password');
    if (!saved || typeof input.password !== 'string' || input.password.length > 128 ||
      !equal(saved, passwordHash(input.password, saved.split(':')[0]))) fail(403, 'Құпиясөз қате.');
    run('DELETE FROM throttle WHERE key=?', 'login:' + ip(req));
    login(req, res);
    return {};
  }
  if (route.startsWith('/api/teacher/')) {
    if (!teacher(req)) fail(401, 'Мұғалім кабинетіне кіріңіз.');
    if (route === '/api/teacher/logout' && method === 'POST') {
      run('DELETE FROM sessions WHERE token=?', hash(cookie(req, 'teacher')));
      issue(req, res, 'teacher', '', 0);
      return {};
    }
    if (route === '/api/teacher/settings') {
      if (method === 'GET') return { unlock: get('unlock') };
      if (method === 'POST') {
        const unlock = clean(input.unlock, 64);
        const password = input.password;
        const saved = get('password');
        if (unlock && !/^[a-zA-Z0-9-]{6,32}$/.test(unlock)) fail(400, 'Код 6–32 латын әрпі, сан немесе дефис болсын.');
        if (password && (typeof password !== 'string' || password.length < 12 || password.length > 128)) fail(400, 'Құпиясөз 12–128 таңба болсын.');
        const effectiveCode = unlock || get('unlock');
        if (password ? password === effectiveCode : equal(saved, passwordHash(effectiveCode, saved.split(':')[0]))) fail(400, 'Құпиясөз бен код бөлек болуы керек.');
        if (unlock) set('unlock', unlock);
        if (password) {
          set('password', passwordHash(password));
          run('DELETE FROM sessions');
          login(req, res);
        }
        return {};
      }
    }
    if (route === '/api/teacher/tests' && method === 'GET') return all('SELECT * FROM tests ORDER BY template,id DESC').map(row => ({ ...row, spec: specOf(row) }));
    if (route === '/api/teacher/install-bbzhm' && method === 'POST') {
      limit('bbzhm-install:' + ip(req), 10);
      const code = clean(input.code, 64).toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(code)) fail(400, 'Іске қосу кодын толық көшіріңіз.');
      return installBbzhm(code);
    }
    if (route === '/api/teacher/save' && method === 'POST') {
      const row = input.id ? testRow(input.id) : null;
      if (input.id && !row) fail(404, 'Тест табылмады.');
      const candidate = row?.locked ? { ...specOf(row), mode: input.spec.mode, open: input.spec.open } : input.spec;
      const spec = validateSpec(candidate);
      const code = clean(input.code, 24).toUpperCase() || (row?.code || token(4).toUpperCase());
      if (!/^[A-Z0-9-]{4,24}$/.test(code)) fail(400, 'Кіру коды 4–24 латын әрпі, сан немесе дефис болсын.');
      if (one('SELECT id FROM tests WHERE code=? AND id<>?', code, row?.id || 0)) fail(409, 'Бұл код қолданылып тұр.');
      if (row) run('UPDATE tests SET spec=?,code=? WHERE id=?', json(spec), code, row.id);
      else run('INSERT INTO tests(code,spec,template) VALUES (?,?,?)', code, json(spec), input.template ? 1 : 0);
      return {};
    }
    if (route === '/api/teacher/copy' && method === 'POST') {
      return copyTest(input);
    }
    if (route === '/api/teacher/delete-test' && method === 'POST') {
      run('DELETE FROM tests WHERE id=?', input.id);
      return {};
    }
    if (route === '/api/teacher/attempt' && method === 'POST') {
      if (input.action === 'delete') run('DELETE FROM attempts WHERE id=?', input.id);
      else if (input.action === 'retry') {
        if (!run('UPDATE attempts SET retry=1 WHERE id=? AND finished IS NOT NULL', input.id).changes) fail(409, 'Қайта әрекет тек аяқталған жұмысқа беріледі.');
      } else fail(400, 'Әрекет белгісіз.');
      return {};
    }
    if (route === '/api/teacher/results' && method === 'GET') {
      const test = testRow(Number(url.searchParams.get('test')));
      if (!test || test.template) fail(404, 'Тест табылмады.');
      const grade = clean(url.searchParams.get('grade'));
      const letter = clean(url.searchParams.get('letter')).toUpperCase();
      return all('SELECT * FROM attempts WHERE test=? ORDER BY registered DESC', test.id)
        .filter(row => (!grade || row.grade === grade) && (!letter || row.letter === letter))
        .map(({ client, identity, spec, ...row }) => ({
          ...row, duplicate: !!one('SELECT 1 FROM attempts WHERE test=? AND id<>? AND (phone=? OR identity=?)', test.id, row.id, row.phone, identity),
          responses: parse(row.responses), events: parse(row.events), score: row.finished ? score({ ...row, spec }) : null
        }));
    }
  }
  if (route === '/api/find' && method === 'POST') {
    limit('find:' + ip(req), 120, 60000);
    const row = one('SELECT * FROM tests WHERE code=? AND template=0', clean(input.code, 24).toUpperCase());
    if (!row) fail(404, 'Код бойынша тест табылмады.');
    const spec = specOf(row);
    return { title: spec.title, subject: spec.subject, instructions: spec.instructions, count: spec.questions.length, minutes: spec.minutes, total: total(spec), open: spec.open };
  }
  if (route === '/api/register' && method === 'POST') {
    limit('register:' + ip(req), 100, 60000);
    const row = one('SELECT * FROM tests WHERE code=? AND template=0', clean(input.code, 24).toUpperCase());
    if (!row) fail(404, 'Тест табылмады.');
    if (current(req)) fail(409, 'Осы құрылғыдағы жұмысты аяқтап, мұғалімнің кодымен шығыңыз.');
    const name = clean(input.name, 120), grade = clean(input.grade, 12), letter = clean(input.letter, 12).toUpperCase();
    const phone = clean(input.phone, 40).replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7');
    if (name.length < 3 || !/^(?:[1-9]|1[012])$/.test(grade) || !/^\p{L}{1,3}$/u.test(letter) ||
      !/^\d{10,15}$/.test(phone)) fail(400, 'Аты-жөніңізді, 1–12 сыныпты, сынып әрпін және телефонды тексеріңіз.');
    const identity = hash(json([norm(name), grade, letter, phone]));
    const previous = one('SELECT * FROM attempts WHERE test=? AND identity=? ORDER BY registered DESC,rowid DESC LIMIT 1', row.id, identity);
    let id = previous?.id;
    const key = token();
    if (!previous || (previous.finished && previous.retry)) {
      if (!specOf(row).open) fail(403, 'Жаңа тіркелу жабық.');
      id = token(16);
      run('INSERT INTO attempts(id,test,identity,name,grade,letter,phone,registered,client) VALUES (?,?,?,?,?,?,?,?,?)',
        id, row.id, identity, name, grade, letter, phone, Date.now(), hash(key));
      if (previous) run('UPDATE attempts SET retry=0 WHERE id=?', previous.id);
    } else {
      if (previous.finished) fail(409, 'Бұл жұмыс тапсырылған. Қайта әрекет қажет болса, мұғалімге жүгініңіз.');
      const events = parse(previous.events);
      if (previous.started && !previous.blocked && events.length < 500) events.push({ time: Date.now(), types: ['reload'] });
      run('UPDATE attempts SET client=?,blocked=?,events=? WHERE id=?', hash(key), previous.started ? 1 : 0, json(events), id);
    }
    issue(req, res, 'student', key, 604800);
    return view(one('SELECT * FROM attempts WHERE id=?', id));
  }
  if (route === '/api/student/state' && method === 'GET') {
    const row = current(req);
    return row ? view(row) : null;
  }
  if (route.startsWith('/api/student/') && method === 'POST') {
    const row = current(req);
    if (!row) fail(401, 'Алдымен тестке тіркеліңіз.');
    if (input.id !== row.id) fail(409, 'Құрылғыдағы белсенді жұмыс өзгерді.');
    const now = Date.now();
    if (route === '/api/student/next') {
      if (!row.finished) fail(409, 'Алдымен жұмысты тапсырыңыз.');
      codeCheck(req, input.code, row);
      run('UPDATE attempts SET client=NULL WHERE id=?', row.id);
      issue(req, res, 'student', '', 0);
      return null;
    }
    if (!row.finished) {
      switch (route) {
        case '/api/student/start': {
          if (row.started) break;
          const test = testRow(row.test);
          const spec = specOf(test);
          if (!spec.open) fail(403, 'Тестке кіру жабық.');
          run('UPDATE tests SET locked=1 WHERE id=?', test.id);
          run('UPDATE attempts SET started=?,deadline=?,spec=? WHERE id=?', now, now + spec.minutes * 60000, test.spec, row.id);
          break;
        }
        case '/api/student/event': {
          if (!row.started) break;
          const types = [...new Set(Array.isArray(input.types) ? input.types.filter(value => eventNames.includes(value)) : [])];
          if (!types.length) break;
          const events = parse(row.events);
          const last = events.at(-1);
          if (row.blocked && last && now - last.time < 2200) last.types = [...new Set([...last.types, ...types])];
          else if (!row.blocked && events.length < 500) events.push({ time: now, types });
          run('UPDATE attempts SET blocked=1,events=? WHERE id=?', json(events), row.id);
          break;
        }
        case '/api/student/unlock':
          if (row.blocked) {
            codeCheck(req, input.code, row);
            run('UPDATE attempts SET blocked=0 WHERE id=?', row.id);
          }
          break;
        case '/api/student/save':
        case '/api/student/finish': {
          if (!row.started || row.blocked) fail(409, 'Жұмысты жалғастыру үшін мұғалім кодын енгізіңіз.');
          const responses = parse(row.responses);
          const updates = input.responses || {};
          for (const [index, value] of Object.entries(updates)) {
            if (!/^\d{1,3}$/.test(index) || Number(index) >= specOf(row).questions.length) continue;
            if (value == null || value === '' || (Array.isArray(value) && !value.length)) delete responses[index];
            else if (typeof value === 'string') responses[index] = clean(value, 2000);
            else if (Array.isArray(value) && value.length <= 30 && value.every(item => typeof item === 'string' && item.length <= 3)) responses[index] = value;
          }
          run('UPDATE attempts SET responses=?, finished=? WHERE id=?', json(responses), route.endsWith('/finish') ? now : null, row.id);
          break;
        }
        default: fail(404, 'Сұрау табылмады.');
      }
    }
    return view(one('SELECT * FROM attempts WHERE id=?', row.id));
  }
  fail(404, 'Бет табылмады.');
}
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/lab.webp': ['lab.webp', 'image/webp']
};
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(json(await api(req, res, url)));
    } else {
      const asset = req.method === 'GET' && (assets[url.pathname] ||
        (illustrationPath.test(url.pathname) ? [url.pathname.slice(1), 'image/webp'] : null));
      if (!asset) fail(404, 'Бет табылмады.');
      try {
        const contents = readFileSync(path.join(__dirname, 'public', asset[0]));
        res.setHeader('Content-Type', asset[1]);
        res.end(contents);
      } catch (error) {
        if (error.code === 'ENOENT') fail(404, 'Файл табылмады.');
        throw error;
      }
    }
  } catch (error) {
    if (!error.status) console.error(error.message);
    res.statusCode = error.status || 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(json({ error: error.status ? error.message : 'Сервер қатесі. Қайталап көріңіз.' }));
  }
});
server.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => {
  console.log('Бағалау Lab порты:', server.address().port);
});
