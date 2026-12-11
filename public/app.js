'use strict';
const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const teacherButton = document.querySelector('#teacher');
const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const labels = {single:'Бір дұрыс жауап', multiple:'Бірнеше дұрыс жауап', match:'Сәйкестендіру', order:'Ретке келтіру', text:'Мәтіндік жауап'};
const modes = {full:'Ұпай мен жауаптарды көрсету',score:'Тек жалпы ұпай',hidden:'Нәтижені жасыру'};
const eventLabels = {fullscreen:'Толық экраннан шығу',visibility:'Қойындыны ауыстыру',blur:'Терезе фокусын жоғалту',reload:'Бетті жаңарту'};
let current, area = '', index = 0, offset = 0, viewPerformance = 0, observedAt = 0;
let lastCode = '', queue = {}, pendingEvents = new Set(), eventTimer, saving = false, notifyTimer, starting = false;
let exams = [], filter = {};
const localKey = id => 'synaq-answers:' + id;
const eventsKey = id => 'synaq-events:' + id;
function localRead(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } }
function localWrite(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { message('Құрылғы жады қолжетімсіз. Жауапты серверге жібереміз.'); } }
function localClear(id) { try { localStorage.removeItem(localKey(id)); localStorage.removeItem(eventsKey(id)); } catch {} }
function message(text) {
  notice.textContent = text;
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => { notice.textContent = ''; }, 5500);
}
async function api(route, data) {
  const response = await fetch('/api/' + route, data === undefined ? {} :
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const payload = await response.json();
  if (!response.ok) throw Object.assign(new Error(payload.error), {status:response.status});
  return payload;
}
function show(markup) { app.innerHTML = markup; }
function on(selector, handler) {
  const target = app.querySelector(selector);
  if (target) target.onclick = () => Promise.resolve().then(handler).catch(error => message(error.message));
}
function form(selector, handler) {
  app.querySelector(selector).onsubmit = async event => {
    event.preventDefault();
    const element = event.currentTarget;
    const submit = element.querySelector('button[type=submit],button:not([type])');
    if (submit) submit.disabled = true;
    try { await handler(Object.fromEntries(new FormData(element)), element); }
    catch (error) { message(error.message); }
    finally { if (submit) submit.disabled = false; }
  };
}
const field = (label, name, value = '', options = '') => '<label>' + h(label) + '<input name="' + name + '" value="' + h(value) + '" ' + options + '></label>';
const textArea = (label, name, value = '') => '<label>' + h(label) + '<textarea name="' + name + '">' + h(value) + '</textarea></label>';
const select = (label, name, options, value) => '<label>' + h(label) + '<select name="' + name + '">' +
  Object.entries(options).map(([key, title]) => '<option value="' + h(key) + '"' + (String(value) === key ? ' selected' : '') + '>' + h(title) + '</option>').join('') + '</select></label>';
const button = (id, title, css = 'secondary') => '<button type="button" id="' + id + '" class="' + css + '">' + h(title) + '</button>';
const pass = (label, name, autocomplete='new-password') => field(label,name,'','type="password" required maxlength="128" autocomplete="' + autocomplete + '"');
const unlockField = () => pass('Мұғалімнің бұғаттан шығару коды', 'code', 'off');
const panel = markup => '<section class="panel narrow">' + markup + '</section>';
const when = value => value ? new Date(value).toLocaleString('kk-KZ') : '—';
function confirmAction(title, details) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.innerHTML = '<form method="dialog"><h2>' + h(title) + '</h2><p>' + h(details) + '</p><div class="row"><button value="yes">Растау</button><button value="no" class="secondary" autofocus>Бас тарту</button></div></form>';
    document.body.append(dialog);
    dialog.onclose = () => { resolve(dialog.returnValue === 'yes'); dialog.remove(); };
    dialog.showModal();
  });
}
function navigateStudent() {
  area = 'student';
  teacherButton.hidden = Boolean(current);
  if (current) return student();
  show('<div class="hero"><section class="hero-intro"><h1>Білім сапасын бағалау</h1><p>Мектепішілік әкімшілік және сыртқы бақылау платформасы</p></section><section class="hero-form"><h2>Тестке кіру</h2><p class="muted">Мұғалім берген кодты енгізіңіз.</p><form id="find">' +
    field('Тест коды','code',lastCode,'required maxlength="24" autocapitalize="characters" autocomplete="off" placeholder="Мысалы, AB12CD"') +
    '<button class="accent">Тестті табу</button></form></section></div>');
  form('#find', async ({code}) => {
    const exam = await api('find',{code});
    lastCode = code;
    register(exam);
  });
}
function examMeta(exam, count, points) {
  return '<div class="row"><span class="pill">' + h(exam.subject || 'Тест') + '</span><span class="pill">' + count + ' сұрақ</span><span class="pill">' + exam.minutes + ' минут</span><span class="pill">' + points + ' ұпай</span></div>';
}
function register(exam) {
  show(panel('<h1>' + h(exam.title) + '</h1>' + examMeta(exam,exam.count,exam.total) +
    '<p>' + h(exam.instructions) + '</p>' + (exam.open ? '' : '<p class="banner">Жаңа тіркелу жабық. Басталған жұмысты жалғастыруға болады.</p>') +
    '<form id="register" autocomplete="off">' + field('Аты-жөні','name','','required maxlength="120"') + '<div class="grid">' +
    field('Сыныбы','grade','','required type="number" min="1" max="12"') +
    field('Сынып әрпі','letter','','required maxlength="3"') + '</div>' +
    field('Телефон нөмірі','phone','','required type="tel" maxlength="40"') +
    '<div class="row"><button>Жалғастыру</button>' + button('back','Кері') + '</div></form>'));
  on('#back', navigateStudent);
  form('#register', async data => { setStudent(await api('register',{ ...data, code:lastCode })); navigateStudent(); });
}
function setStudent(value) {
  if (value?.id !== current?.id) {
    index = 0;
    queue = value ? localRead(localKey(value.id), {}) : {};
    pendingEvents = new Set(value ? localRead(eventsKey(value.id), []) : []);
  }
  current = value;
  if (value) {
    offset = value.serverNow;
    viewPerformance = performance.now();
    observedAt = Date.now();
    if (value.finished) { queue = {}; pendingEvents.clear(); localClear(value.id); }
  }
}
function questionMedia(q) {
  if (!q.stimulus) return '';
  if (q.media === 'table') return '<div class="scroll"><table>' + q.stimulus.split('\n').map((line, i) => {
    const tag = i ? 'td' : 'th';
    return '<tr>' + line.split('|').map(cell => '<' + tag + '>' + h(cell.trim()) + '</' + tag + '>').join('') + '</tr>';
  }).join('') + '</table></div>';
  if (q.media === 'graph') {
    const rows = q.stimulus.split('\n').map(line => line.split('|'));
    const max = Math.max(1, ...rows.map(([,number]) => Number(number)));
    return '<div>' + rows.map(([label,number]) => '<div class="row"><span>' + h(label) + '</span><progress max="' + max + '" value="' + Number(number) + '"></progress><span>' + h(number) + '</span></div>').join('') + '</div>';
  }
  if (q.media === 'image') return '<div class="question-media"><img alt="Тапсырма суреті" src="' + h(q.stimulus) + '"></div>';
  return '<p class="question-media">' + h(q.stimulus) + '</p>';
}
function answers(q, response) {
  if (q.type === 'text') return textArea('Жауабыңыз','answer',response || '');
  if (q.type === 'single' || q.type === 'multiple') return q.options.map((value,i) => {
    const id = String(i + 1);
    const checked = (Array.isArray(response) ? response.includes(id) : response === id) ? ' checked' : '';
    return '<label class="option"><input type="' + (q.type === 'single' ? 'radio' : 'checkbox') + '" name="answer" value="' + id + '"' + checked + '>' + h(value) + '</label>';
  }).join('');
  const right = q.type === 'match' ? q.right : q.options;
  return q.options.map((value,i) => select(q.type === 'match' ? value : (i + 1) + '-орын','answer',{'0':'— Таңдаңыз —',...Object.fromEntries(right.map((item,j) => [j + 1,item]))},response?.[i] || '0')).join('');
}
function codeForm(id, text) { return '<form id="' + id + '" autocomplete="off">' + unlockField() + '<button>' + h(text) + '</button></form>'; }
function active() { return area === 'student' && current?.started && !current.finished; }
async function fullscreen() {
  if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
  try { await document.documentElement.requestFullscreen(); } catch { message('Браузер толық экранға өтуге рұқсат бермеді.'); }
}
function student() {
  const a = current;
  teacherButton.hidden = true;
  if (a.finished) {
    show(panel('<h1>Жұмыс тапсырылды</h1>' + (a.result ? '<p class="banner">Ұпай: ' + a.result.points + ' / ' + a.result.total + '</p>' : '<p>Нәтижені мұғалімнен біле аласыз.</p>') +
      (a.review ? '<ol>' + a.review.map(q => '<li><strong>' + h(q.prompt) + '</strong><p>Жауабыңыз: ' + h(displayAnswer(q,q.response)) + '<br>Дұрыс жауап: ' + h(displayAnswer(q,q.answer)) + '</p></li>').join('') + '</ol>' : '') +
      codeForm('next','Келесі оқушы')));
    form('#next', async data => {
      await api('student/next',{...data,id:a.id});
      localClear(a.id);
      lastCode = '';
      setStudent(null);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      navigateStudent();
    });
    return;
  }
  if (!a.started) {
    show(panel('<h1>' + h(a.spec.title) + '</h1>' + examMeta(a.spec,a.count,a.total) + '<p>' + h(a.spec.instructions) + '</p>' +
      '<p class="banner">Тест толық экранда өтеді. Бетті жаңартсаңыз, қойындыны ауыстырсаңыз немесе толық экраннан шықсаңыз, жұмысты мұғалім коды арқылы жалғастырасыз. Осы кезде таймер жүре береді. Уақыт біткенде серверде сақталған жауаптар тапсырылады.</p>' +
      '<p class="muted">Сайт Windows-та Alt+Tab, басқа қолданбалар мен браузердің барлық ЖИ құралдарын толық бұғаттай алмайды.</p>' +
      button('start','Тестті бастау','')));
    app.querySelector('#start').onclick = async event => {
      if (starting) return;
      starting = true;
      event.currentTarget.disabled = true;
      try {
        await fullscreen();
        setStudent(await api('student/start',{id:a.id}));
        student();
      } catch (error) { message(error.message); student(); }
      finally { starting = false; }
    };
    return;
  }
  const clock = '<span id="clock" class="timer" aria-label="Қалған уақыт"></span>';
  if (a.blocked || pendingEvents.size) {
    show(panel('<div class="row spread"><h1>Тест уақытша бұғатталды</h1>' + clock + '</div><p>Таймер жалғасып жатыр. Жалғастыру үшін мұғалім кодын енгізіңіз.</p>' + codeForm('unlock','Жалғастыру')));
    form('#unlock', async (data, element) => {
      element.reset();
      if (saving) throw new Error('Дерек жіберіліп жатыр. Қайталап көріңіз.');
      await sendEvents();
      setStudent(await api('student/unlock',{...data,id:a.id}));
      if (!current.finished) await fullscreen();
      student();
      await sync();
    });
    tick();
    return;
  }
  const q = a.spec.questions[index];
  if (!q) return;
  const responses = {...a.responses,...queue};
  show('<section class="panel"><div class="row spread"><h1>' + h(a.spec.title) + '</h1>' + clock + '</div><div class="row" id="nav" aria-label="Сұрақтар">' +
    a.spec.questions.map((_,i) => '<button data-index="' + i + '" class="secondary ' + (responses[i] ? 'done ' : '') + (i === index ? 'selected' : '') + '">' + (i + 1) + '</button>').join('') +
    '</div></section><section class="panel"><div class="row"><span class="pill">' + (index+1) + ' / ' + a.count + '</span><span class="pill">' + q.points + ' ұпай</span></div><h2>' + h(q.prompt) + '</h2>' +
    questionMedia(q) + '<div id="answers">' + answers(q,responses[index]) + '</div></section><div class="row spread"><div class="row">' +
    button('previous','Алдыңғы') + button('forward','Келесі') + '</div><span id="sync-status" class="muted"></span>' + button('finish','Жұмысты тапсыру','') + '</div>');
  app.querySelector('#previous').disabled = index === 0;
  app.querySelector('#forward').disabled = index === a.count - 1;
  const jump = value => { index = value; student(); };
  app.querySelectorAll('[data-index]').forEach(target => { target.onclick = () => jump(Number(target.dataset.index)); });
  on('#previous', () => jump(index-1));
  on('#forward', () => jump(index+1));
  const container = app.querySelector('#answers');
  container.oninput = () => {
    const controls = [...container.querySelectorAll('[name=answer]')];
    let value;
    if (q.type === 'text') value = controls[0].value;
    else if (q.type === 'single') value = controls.find(item => item.checked)?.value || null;
    else if (q.type === 'multiple') value = controls.filter(item => item.checked).map(item => item.value);
    else value = controls.some(item => item.value !== '0') ? controls.map(item => item.value) : null;
    queue[index] = value;
    localWrite(localKey(a.id),queue);
    app.querySelector('[data-index="' + index + '"]').classList.toggle('done', Boolean(value?.length));
    displaySync();
  };
  on('#finish', async () => {
    if (!await confirmAction('Жұмысты тапсыру', 'Тапсырғаннан кейін жауаптарды өзгерте алмайсыз.')) return;
    if (saving || pendingEvents.size) throw new Error('Сақтау аяқталғанша күтіңіз немесе мұғалім кодын енгізіңіз.');
    saving = true;
    try { setStudent(await api('student/finish',{id:a.id,responses:queue})); student(); }
    finally { saving = false; }
  });
  displaySync();
  tick();
}
function displayAnswer(q,value) {
  if (value == null) return 'Жауап берілмеген';
  const options = (q.right?.length ? q.right : q.options) || [];
  const lookup = id => options[Number(id) - 1] || id;
  return Array.isArray(value) ? value.map(lookup).join(', ') : (q.type === 'text' ? value : lookup(value));
}
function displaySync() {
  const target = app.querySelector('#sync-status');
  if (target) target.textContent = Object.keys(queue).length ? 'Құрылғыда сақталды, жіберу күтілуде' : 'Сервермен синхрондалды';
}
function tick() {
  const clock = app.querySelector('#clock');
  if (!clock || !active()) return;
  const elapsed = Math.max(performance.now() - viewPerformance, Date.now() - observedAt);
  const seconds = Math.max(0,Math.ceil((current.deadline-offset-elapsed)/1000));
  clock.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0');
}
async function sendEvents() {
  if (!active() || !pendingEvents.size) return;
  const id = current.id;
  const types = [...pendingEvents];
  const value = await api('student/event',{id,types});
  if (current?.id !== id) return;
  types.forEach(type => pendingEvents.delete(type));
  localWrite(eventsKey(id), [...pendingEvents]);
  setStudent(value);
}
async function sync() {
  if (!active() || saving) return;
  saving = true;
  const id = current.id;
  try {
    if (pendingEvents.size) await sendEvents();
    if (!active()) return student();
    const batch = {...queue};
    const old = current;
    const value = !current.blocked && Object.keys(batch).length ?
      await api('student/save',{id,responses:batch}) : await api('student/state');
    if (current?.id !== id) return;
    if (!value) { localClear(id); setStudent(null); return navigateStudent(); }
    if (!old.blocked && !value.blocked) {
      for (const [key, answer] of Object.entries(batch)) if (queue[key] === answer) delete queue[key];
      localWrite(localKey(id),queue);
    }
    setStudent(value);
    if (value.finished || old.blocked !== value.blocked) student();
    displaySync();
  } catch {
    displaySync();
  } finally { saving = false; }
}
function record(type) {
  if (!active() || starting) return;
  const wasBlocked = current.blocked || pendingEvents.size;
  pendingEvents.add(type);
  localWrite(eventsKey(current.id), [...pendingEvents]);
  if (!wasBlocked) student();
  clearTimeout(eventTimer);
  eventTimer = setTimeout(sync,350);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) record('visibility'); });
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) record('fullscreen'); });
window.addEventListener('blur', () => record('blur'));
window.addEventListener('online', sync);
document.addEventListener('contextmenu', event => { if (active()) event.preventDefault(); });
setInterval(tick, 250);
setInterval(sync, 2200);
async function teacherHome(tab = 'tests', addedId = null) {
  const status = await api('status');
  if (!status.teacher) {
    area = 'login';
    const setup = !status.configured;
    show(panel('<h1>' + (setup ? 'Мұғалім кабинетін орнату' : 'Мұғалім кабинеті') + '</h1><form id="login">' +
      (setup ? '<p>Алғашқы кіруге сервердегі бір реттік орнату коды қажет.</p>' + pass('Бір реттік орнату коды','code','off') : '') +
      pass(setup ? 'Жаңа құпиясөз (кемінде 12 таңба)' : 'Құпиясөз','password',setup ? 'new-password' : 'current-password') +
      (setup ? pass('Бөлек бұғаттан шығару коды (6–32 таңба)','unlock') : '') + '<button>Кіру</button></form>'));
    form('#login', async data => { await api(setup ? 'setup' : 'login',data); await teacherHome(); });
    return;
  }
  area = 'teacher';
  exams = await api('teacher/tests');
  show('<div class="row spread"><h1>Мұғалім кабинеті</h1>' + button('logout','Шығу') + '</div>' +
    '<nav class="row" aria-label="Кабинет бөлімдері">' + button('tests','Тесттерім') + button('analytics','Аналитика') + button('settings','Баптаулар') +
    '</nav><br><div id="desk"></div>');
  on('#logout', async () => { await api('teacher/logout',{}); navigateStudent(); });
  on('#tests', () => teacherHome());
  on('#analytics', () => teacherHome('analytics'));
  on('#settings', () => teacherHome('settings'));
  if (tab === 'analytics') return analytics();
  if (tab === 'settings') return settings();
  const added = exams.find(item => item.id === addedId);
  const list = (items, templates) => items.length ? items.map(item =>
    '<section class="panel"><div class="row spread"><div><h3>' + h(item.spec.title) + '</h3>' +
    (templates ?
      '<p>' + h(item.spec.description || item.spec.instructions || 'Дайын тест үлгісі.') + '</p>' +
      '<div class="row">' + [item.spec.grade && item.spec.grade + '-сынып', item.spec.subject, item.spec.questions.length + ' сұрақ',
        item.spec.minutes + ' минут', item.spec.questions.reduce((sum, question) => sum + question.points, 0) + ' ұпай']
        .filter(Boolean).map(label => '<span class="pill">' + h(label) + '</span>').join('') + '</div>' :
      '<span class="pill">' + h(item.code) + '</span> <span class="pill">' + (item.spec.open ? 'Кіру ашық' : 'Кіру жабық') + '</span>') +
    '</div><div class="row"><button class="secondary" data-action="edit" data-id="' + item.id + '">Өңдеу</button>' +
    '<button data-action="copy" data-id="' + item.id + '"' + (templates ? '' : ' class="secondary"') + '>' + (templates ? 'Тестті қосу' : 'Көшірме жасау') + '</button>' +
    (templates ? '<button class="secondary" data-action="key" data-id="' + item.id + '">Жауап кілтін жүктеу</button>' :
      '<button class="secondary" data-action="results" data-id="' + item.id + '">Нәтижелер</button>') +
    '<button class="danger" data-action="delete" data-id="' + item.id + '">' + (templates ? 'Үлгіні жою' : 'Тестті жою') + '</button></div></div></section>').join('') :
    '<p class="muted">' + (templates ? 'Үлгі жоқ.' : 'Тест жоқ. Жаңасын жасаңыз немесе үлгіден қосыңыз.') + '</p>';
  app.querySelector('#desk').innerHTML = (added ? '<section class="panel row spread"><p role="status"><strong>' + h(added.spec.title) +
    '</strong> тесті қосылды. Кіру коды <strong>' + h(added.code) + '</strong>.</p>' + button('open-added','Тестті ашу') + '</section>' : '') +
    '<div class="row spread"><h2>Тесттерім</h2>' + button('new-test','Жаңа тест','') + '</div>' +
    list(exams.filter(exam => !exam.template),false) + '<div class="row spread"><h2>Дайын үлгілер</h2>' + button('new-template','Жаңа үлгі') + '</div>' +
    (status.bbzhmInstalled ? '' : '<section class="panel"><h3>ББЖМ үлгілік тапсырмалары · 9-сынып</h3>' +
      '<form id="install-bbzhm">' + pass('Үлгіні іске қосу коды','code','off') + '<button>ББЖМ үлгісін іске қосу</button></form></section>') +
    list(exams.filter(exam => exam.template),true);
  if (!status.bbzhmInstalled) {
    form('#install-bbzhm', async ({code}) => {
      await api('teacher/install-bbzhm',{code});
      await teacherHome();
      message('ББЖМ дайын үлгілерге қосылды.');
    });
  }
  on('#open-added', () => editor(added));
  on('#new-test', () => editor());
  on('#new-template', () => editor(null,true));
  app.querySelectorAll('[data-action]').forEach(target => {
    const storageKey = 'test-copy:' + target.dataset.id;
    let pendingCopy;
    target.onclick = async () => {
      const item = exams.find(exam => exam.id === Number(target.dataset.id));
      try {
        switch (target.dataset.action) {
          case 'edit': return editor(item);
          case 'key': return exportAnswerKey(item);
          case 'results': filter = {test:String(item.id)}; return await teacherHome('analytics');
          case 'copy': {
            if (target.disabled) return;
            target.disabled = true;
            try {
              try { pendingCopy ||= sessionStorage.getItem(storageKey); } catch {}
              pendingCopy ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,'0')).join('');
              try { sessionStorage.setItem(storageKey,pendingCopy); } catch {}
              const result = await api('teacher/copy',{id:item.id,request:pendingCopy});
              await teacherHome('tests',result.id);
              try { sessionStorage.removeItem(storageKey); } catch {}
            } catch (error) {
              if (error.status === 410) {
                pendingCopy = null;
                try { sessionStorage.removeItem(storageKey); } catch {}
              }
              throw error;
            } finally { target.disabled = false; }
            return;
          }
          case 'delete':
            if (!await confirmAction(item.template ? 'Үлгіні жою' : 'Тестті жою',item.template ?
              'Үлгі жойылады. Одан жасалған тесттер сақталады.' : 'Тест және оның барлық нәтижесі біржола жойылады.')) return;
            await api('teacher/delete-test',{id:item.id});
            return await teacherHome();
        }
      } catch (error) { message(error.message); }
    };
  });
}
function editor(item, template = false) {
  const spec = item?.spec || { minutes:20, mode:'score', questions:[{}] };
  template = item ? !!item.template : template;
  const desk = app.querySelector('#desk');
  desk.innerHTML = '<section class="panel"><h2>' + (template ? 'Үлгі редакторы' : 'Тест редакторы') + '</h2><form id="edit">' +
    (item?.locked ? '<p class="banner">Тест басталғандықтан сұрақтар, ұпайлар және уақыт бекітілген. Кіруді, кодты және нәтиже режимін өзгерте аласыз.</p>' :
      field('Атауы','title',spec.title,'required maxlength="250"') + '<div class="grid">' +
      field('Пән','subject',spec.subject) + field('Сынып','grade',spec.grade) + field('Уақыт (минут)','minutes',spec.minutes,'required type="number" min="1" max="240"') +
      '</div>' + field('Қысқаша сипаттама','description',spec.description,'maxlength="400"') + textArea('Нұсқаулық','instructions',spec.instructions)) +
    '<div class="grid">' + (template ? '' : field('Кіру коды (бос қалса, жасалады)','code',item?.code,'maxlength="24"')) +
    select('Нәтижені көрсету','mode',modes,spec.mode) + '</div>' +
    (template ? '' : '<label><input type="checkbox" name="open"' + (spec.open ? ' checked' : '') + '> Оқушыларға кіруді ашу</label>') +
    (item?.locked ? '' : '<div id="questions"></div>' + button('add-question','Сұрақ қосу')) +
    '<div class="row"><button>Сақтау</button>' + button('cancel-edit','Бас тарту') + '</div></form></section>';
  const list = app.querySelector('#questions');
  function append(q) {
    const block = document.createElement('fieldset');
    block.innerHTML = '<legend>Тапсырма</legend>' + textArea('Сұрақ мәтіні','prompt',q.prompt) +
      '<div class="grid">' + select('Түрі','type',labels,q.type || 'single') + field('Бағыт','direction',q.direction) +
      field('Ұпай','points',q.points || 1,'required type="number" min="1" max="100"') +
      select('Дерек түрі','media',{text:'Мәтін',table:'Кесте',graph:'Бағанды диаграмма',image:'Сурет'},q.media || 'text') + '</div>' +
      textArea('Дерек (кесте: бағандарды | арқылы бөліңіз, диаграмма: атау | сан, сурет: HTTPS сілтемесі)','stimulus',q.stimulus) +
      '<div data-options>' + textArea('Нұсқалар (әр жолда бір нұсқа)','options',q.options?.join('\n')) + '</div>' +
      '<div data-right>' + textArea('Оң жақ нұсқалар (әр жолда бір нұсқа)','right',q.right?.join('\n')) + '</div>' +
      textArea('Жауап кілті','answer',Array.isArray(q.answer) ? q.answer.join('\n') : q.answer) +
      '<p class="muted" data-hint></p><button type="button" class="danger" data-remove>Сұрақты алып тастау</button>';
    const hints = {single:'Дұрыс нұсқаның реттік санын жазыңыз.',multiple:'Әр дұрыс нұсқаның реттік санын бөлек жолға жазыңыз.',match:'Сол жақтағы әр элементке сәйкес оң жақ нұсқаның реттік санын бөлек жолға жазыңыз.',order:'Дұрыс реттегі нұсқа сандарын бөлек жолдарға жазыңыз.',text:'Әр қабылданатын жауапты бөлек жолға жазыңыз. Әріп регистрі мен артық бос орын ескерілмейді.'};
    const type = block.querySelector('[name=type]');
    const paint = () => {
      block.querySelector('[data-options]').hidden = type.value === 'text';
      block.querySelector('[data-right]').hidden = type.value !== 'match';
      block.querySelector('[data-hint]').textContent = hints[type.value] + ' Толық дұрыс жауапқа тапсырманың барлық ұпайы беріледі.';
    };
    type.onchange = paint;
    block.querySelector('[data-remove]').onclick = () => block.remove();
    paint();
    list.append(block);
  }
  if (list) spec.questions.forEach(append);
  on('#add-question', () => append({}));
  on('#cancel-edit', () => teacherHome());
  const lines = text => text.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  form('#edit', async (data, element) => {
    const questions = [...(list?.children || [])].map(block => {
      const entries = Object.fromEntries([...block.querySelectorAll('[name]')].map(control => [control.name,control.value]));
      return {...entries,options:lines(entries.options),right:lines(entries.right),answer:entries.type === 'single' ? entries.answer.trim() : lines(entries.answer)};
    });
    await api('teacher/save',{id:item?.id,code:data.code,template,spec:{...data,open:!!element.elements.open?.checked,questions}});
    await teacherHome();
  });
}
async function settings() {
  const data = await api('teacher/settings');
  app.querySelector('#desk').innerHTML = '<section class="panel narrow"><h2>Кабинет баптаулары</h2><p>Ортақ бұғаттан шығару коды: <strong>' + h(data.unlock) + '</strong></p><form id="settings-form">' +
    field('Жаңа бұғаттан шығару коды','unlock','','type="password" autocomplete="new-password" maxlength="32"') +
    field('Жаңа кабинет құпиясөзі','password','','type="password" autocomplete="new-password" maxlength="128"') +
    '<p class="muted">Өзгеріссіз қалатын өрісті бос қалдырыңыз.</p><button>Сақтау</button></form></section>';
  form('#settings-form', async values => { await api('teacher/settings',values); message('Баптаулар сақталды.'); await settings(); });
}
function downloadCsv(table, filename) {
  const csvCell = value => {
    let safe = String(value ?? '');
    if (/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(safe)) safe = "'" + safe;
    return '"' + safe.replaceAll('"','""') + '"';
  };
  const url = URL.createObjectURL(new Blob(['\uFEFF' + table.map(row => row.map(csvCell).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
function exportAnswerKey(template) {
  const rows = template.spec.questions.map((question, index) => [
    index + 1, question.direction, question.prompt,
    question.type === 'single' ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[Number(question.answer) - 1] || question.answer : '',
    displayAnswer(question,question.answer), question.points
  ]);
  downloadCsv([['№','Бағыт','Сұрақ','Нұсқа','Дұрыс жауап','Ұпай'],...rows], 'Bagalau-Lab-answer-key-' + template.id + '.csv');
}
function exportCsv(rows, exam) {
  const table = [['Аты-жөні','Сынып','Әріп','Телефон','Тіркелді','Бастады','Аяқтады','Ұпай','Ең көп ұпай','Жауаптар','Оқиғалар'],
    ...rows.map(row => [row.name,row.grade,row.letter,"'" + row.phone,when(row.registered),when(row.started),when(row.finished),row.score?.points,row.score?.total,JSON.stringify(row.responses),
      row.events.map(event => when(event.time) + ': ' + event.types.map(type => eventLabels[type]).join(', ')).join(' | ')])];
  downloadCsv(table, 'Bagalau-Lab-' + exam.code + '.csv');
}
async function analytics() {
  const options = exams.filter(exam => !exam.template);
  const desk = app.querySelector('#desk');
  if (!options.length) { desk.innerHTML = '<section class="panel"><h2>Аналитика</h2><p>Талдау үшін алдымен тест қосыңыз.</p></section>'; return; }
  const exam = options.find(item => String(item.id) === filter.test) || options[0];
  const rows = await api('teacher/results?' + new URLSearchParams({test:String(exam.id), grade:filter.grade || '',letter:filter.letter || ''}));
  const finished = rows.filter(row => row.finished);
  const earned = finished.reduce((sum,row) => sum + row.score.points,0);
  const available = finished.reduce((sum,row) => sum + row.score.total,0);
  const pct = (value,base) => base ? (100 * value / base).toFixed(1) + '%' : '—';
  const questions = exam.spec.questions.map((q,i) => ({...q,i,correct:finished.filter(row => row.score.marks[i] === q.points).length,
    earned:finished.reduce((sum,row) => sum + row.score.marks[i],0)}));
  const directions = new Map();
  for (const q of questions) {
    const name = q.direction || 'Бағыт көрсетілмеген';
    const value = directions.get(name) || {earned:0,max:0};
    value.earned += q.earned;
    value.max += finished.length * q.points;
    directions.set(name,value);
  }
  const bar = (numerator,denominator) => '<div class="row"><progress max="' + (denominator || 1) + '" value="' + numerator + '"></progress><span>' + pct(numerator,denominator) + '</span></div>';
  const detail = row => '<details><summary>Жауаптар мен оқиғалар</summary><ol>' + Object.entries(row.responses).map(([i,value]) =>
    '<li>' + h(exam.spec.questions[i]?.prompt) + ': ' + h(displayAnswer(exam.spec.questions[i] || {},value)) + '</li>').join('') +
    '</ol><ul>' + row.events.map(event => '<li>' + h(when(event.time)) + ' · ' + h(event.types.map(type => eventLabels[type]).join(', ')) + '</li>').join('') +
    '</ul></details>';
  desk.innerHTML = '<section class="panel"><div class="row spread"><h2>Аналитика</h2>' + button('csv','CSV жүктеу') + '</div>' +
    '<form id="filters"><div class="grid">' + select('Тест','test',Object.fromEntries(options.map(item => [item.id,item.spec.title + ' · ' + item.code])),exam.id) +
    field('Сынып','grade',filter.grade,'placeholder="Барлығы"') + field('Сынып әрпі','letter',filter.letter,'placeholder="Барлығы"') +
    '</div><button>Сүзу</button></form></section><section class="panel"><div class="grid">' +
    [['Тіркелген жұмыс',rows.length],['Бастаған жұмыс',rows.filter(row => row.started).length],['Аяқталған жұмыс',finished.length],
      ['Орташа ұпай',finished.length ? (earned / finished.length).toFixed(1) : '—'],['Орындау пайызы',pct(earned,available)]]
      .map(([label,value]) => '<div><small>' + label + '</small><h2>' + value + '</h2></div>').join('') +
    '</div><p class="muted">Көрсеткіштер сүзілген жұмыстар бойынша есептеледі. Қайта берілген әр әрекет жеке жұмыс. Орындау пайызы — аяқталған жұмыстардың жинаған ұпайын сол жұмыстардың мүмкін ұпайына бөлу.</p></section>' +
    '<section class="panel"><h2>Бағыттар</h2>' + [...directions].map(([name,value]) => '<p>' + h(name) + '</p>' + bar(value.earned,value.max)).join('') +
    '</section><section class="panel"><h2>Тапсырмалар</h2><p class="muted">Ең қиын тапсырмалар басында. Дұрыс жауап үлесі аяқталған жұмыстардан есептеледі. Бос жауап дұрыс болып саналмайды.</p>' +
    '<div class="scroll"><table><thead><tr><th>Сұрақ</th><th>Дұрыс жауап</th><th>Үлес</th></tr></thead><tbody>' +
    questions.sort((a,b) => a.correct - b.correct).map(q => '<tr><td>' + (q.i+1) + '. ' + h(q.prompt) + '</td><td>' + q.correct + ' / ' + finished.length + '</td><td>' + bar(q.correct,finished.length) + '</td></tr>').join('') +
    '</tbody></table></div></section><section class="panel"><h2>Оқушылар жұмысы</h2><p class="muted">Браузер оқиғалары бақылауға арналған. Оқиға өздігінен көшіруді дәлелдемейді.</p><div class="scroll"><table><thead><tr><th>Оқушы</th><th>Мәртебе</th><th>Ұпай</th><th>Әрекеттер</th></tr></thead><tbody>' +
    rows.map(row => '<tr><td><strong>' + h(row.name) + '</strong><br>' + h(row.grade + row.letter) + ' · ' + h(row.phone) +
      (row.duplicate ? '<br><span class="pill">Қайталануы мүмкін</span>' : '') + '</td><td>' +
      (row.finished ? 'Аяқталды' : row.started ? 'Бастады' : 'Тіркелді') + '<br><small>' + h(when(row.finished || row.started || row.registered)) +
      '</small></td><td>' + (row.score ? row.score.points + ' / ' + row.score.total : '—') + '</td><td>' + detail(row) +
      '<div class="row">' + (row.finished ? '<button type="button" class="secondary" data-retry="' + row.id + '"' + (row.retry ? ' disabled' : '') + '>' +
      (row.retry ? 'Қайта әрекет берілді' : 'Қайта әрекет беру') + '</button>' : '') +
      '<button type="button" class="danger" data-delete="' + row.id + '">Жұмысты жою</button></div></td></tr>').join('') +
    '</tbody></table></div></section>';
  form('#filters', async data => { filter = data; await analytics(); });
  on('#csv', () => exportCsv(rows,exam));
  for (const action of ['retry','delete']) {
    desk.querySelectorAll('[data-' + action + ']').forEach(target => {
      target.onclick = async () => {
        try {
          if (action === 'delete' && !await confirmAction('Оқушы жұмысын жою','Жауаптары, ұпайы және журнал жазбалары біржола жойылады.')) return;
          await api('teacher/attempt',{id:target.dataset[action],action});
          await analytics();
        } catch (error) { message(error.message); }
      };
    });
  }
}

document.querySelector('#home').onclick = event => { event.preventDefault(); navigateStudent(); };
teacherButton.onclick = () => teacherHome().catch(error => message(error.message));
async function boot() {
  try {
    setStudent(await api('student/state'));
    if (current?.started && !current.finished) {
      pendingEvents.add('reload');
      localWrite(eventsKey(current.id), [...pendingEvents]);
    }
    navigateStudent();
    if (pendingEvents.size) sync();
  } catch {
    show(panel('<h1>Серверге қосылу мүмкін болмады</h1><p>Байланысты тексеріп, бетті жаңартыңыз. Құрылғыда сақталған жауаптар байланыс қалпына келгенде жіберіледі.</p>'));
    window.addEventListener('online',boot,{once:true});
  }
}
boot();
