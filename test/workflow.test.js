'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

test('SYNAQ: setup, exam, persistence, proctoring, grading and analytics', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synaq-test-'));
  let server;
  let base;
  t.after(async () => {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    server = spawn(process.execPath, ['server.js'], {
      env: { ...process.env, PORT:'0', HOST:'127.0.0.1', DATA_DIR:dir, SETUP_CODE:'integration-setup', PUBLIC_HTTPS:'0' }
    });
    const [output] = await once(server.stdout, 'data');
    base = 'http://127.0.0.1:' + String(output).trim().split(' ').at(-1);
  }
  function client() {
    const cookies = new Map();
    return async (route, body, status = 200) => {
      const headers = { Cookie: [...cookies].map(([key,value]) => key + '=' + value).join('; ') };
      if (body) headers['Content-Type'] = 'application/json';
      const result = await fetch(base + route, body ? {method:'POST',headers,body:JSON.stringify(body)} : {headers});
      for (const header of result.headers.getSetCookie()) {
        const [key,value] = header.split(';')[0].split('=');
        if (value) cookies.set(key,value);
        else cookies.delete(key);
      }
      const payload = route.startsWith('/api/') ? await result.json() : await result.text();
      assert.equal(result.status,status,JSON.stringify(payload));
      return payload;
    };
  }
  await start();
  const teacher = client(), student = client(), stranger = client();
  assert.match(await student('/'), /lang="kk"/);
  await stranger('/api/teacher/results?test=1',undefined,401);
  assert.equal((await teacher('/api/status')).configured,false);
  await teacher('/api/setup',{code:'integration-setup',password:'example-test-password',unlock:'unlock23'});
  const [template] = await teacher('/api/teacher/tests');
  assert.equal(template.template,1);
  const copy = {id:template.id,request:'a'.repeat(32)};
  const [created,replayed] = await Promise.all([
    teacher('/api/teacher/copy',copy),
    teacher('/api/teacher/copy',copy)
  ]);
  assert.deepEqual(created,replayed);
  const [exam] = await teacher('/api/teacher/tests');
  assert.equal(exam.id,created.id);
  assert.notEqual(exam.code,template.code);
  assert.equal(exam.spec.open,false);
  assert.deepEqual(await teacher('/api/teacher/results?test=' + exam.id),[]);
  exam.spec.open = true;
  exam.spec.mode = 'score';
  await teacher('/api/teacher/save',exam);
  const details = {code:exam.code,name:'Сынақ Оқушы',grade:'6',letter:'А',phone:'+7 700 111 22 33'};
  assert.equal((await student('/api/find',{code:exam.code})).count,2);
  const attempt = await student('/api/register',details);
  const id = attempt.id;
  assert.deepEqual(attempt.spec.questions,[]);
  const started = await student('/api/student/start',{id});
  assert.equal(started.spec.questions.length,2);
  assert.ok(started.spec.questions.every(question => !Object.hasOwn(question,'answer')));
  assert.ok(started.deadline > started.serverNow);
  await student('/api/student/save',{id,responses:{0:'3'}});
  server.kill();
  await once(server,'exit');
  await start();
  assert.equal((await student('/api/student/state')).responses[0],'3');
  await student('/api/student/event',{id,types:['visibility','blur']});
  await student('/api/student/event',{id,types:['fullscreen']});
  await student('/api/student/save',{id,responses:{1:['1','3','4']}},409);
  await student('/api/student/unlock',{id,code:'wrong'},403);
  assert.equal((await student('/api/student/unlock',{id,code:'unlock23'})).blocked,false);
  const result = await student('/api/student/finish',{id,responses:{1:['4','3','1']}});
  assert.deepEqual(result.result,{points:3,total:3});
  assert.equal(result.review,null);
  const [row] = await teacher('/api/teacher/results?test=' + exam.id + '&grade=6');
  assert.equal(row.events.length,1);
  assert.equal(row.events[0].types.length,3);
  assert.equal(row.score.points,3);
  await student('/api/student/next',{id,code:'unlock23'});
  assert.equal(await student('/api/student/state'),null);
  await student('/api/register',details,409);
  await teacher('/api/teacher/attempt',{id,action:'retry'});
  const retry = await student('/api/register',details);
  assert.notEqual(retry.id,id);
  await student('/api/student/start',{id:retry.id});
  await student('/api/student/save',{id:retry.id,responses:{0:'3'}});
  const db = new DatabaseSync(path.join(dir,'synaq.sqlite'));
  db.prepare('UPDATE attempts SET deadline=? WHERE id=?').run(Date.now()-1000,retry.id);
  db.close();
  const expired = await student('/api/student/state');
  assert.equal(expired.finished,expired.deadline);
  assert.deepEqual(expired.result,{points:1,total:3});
  exam.spec.questions[0].answer = '1';
  await teacher('/api/teacher/save',exam);
  assert.equal((await teacher('/api/teacher/tests'))[0].spec.questions[0].answer,'3');
  assert.deepEqual(await teacher('/api/teacher/copy',copy),created);
  const another = await teacher('/api/teacher/copy',{...copy,request:'b'.repeat(32)});
  assert.notEqual(another.id,created.id);
  assert.notEqual(another.code,created.code);
  const tests = await teacher('/api/teacher/tests');
  assert.equal(tests.filter(row => !row.template).length,2);
  assert.equal(tests.find(row => row.id === another.id).spec.open,false);
  assert.deepEqual(await teacher('/api/teacher/results?test=' + another.id),[]);
  const originalResults = await teacher('/api/teacher/results?test=' + exam.id);
  assert.deepEqual(originalResults.find(row => row.id === id).score,{marks:[1,2],points:3,total:3});
  assert.equal((await teacher('/api/teacher/settings')).unlock,'unlock23');
  await teacher('/api/teacher/delete-test',{id:another.id});
  await teacher('/api/teacher/copy',{...copy,request:'b'.repeat(32)},410);
});
