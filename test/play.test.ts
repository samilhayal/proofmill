// The robot user against small apps with one known fault each. No model, a local server only.
// Playwright is not a dependency of the factory: PROOFMILL_PLAYWRIGHT names a project that has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { loadPlay, play, type PlayConfig } from '../src/play/play.ts';
import { loadGates } from '../src/gates/gates.ts';
import { protectedFiles } from '../src/tests/lock.ts';

const modules = path.join(process.env.PROOFMILL_PLAYWRIGHT ?? path.join(import.meta.dirname, '..'), 'node_modules');
const skip = existsSync(path.join(modules, 'playwright')) ? false : 'playwright not found; set PROOFMILL_PLAYWRIGHT';

async function site(body: string, config: Partial<PlayConfig>, o: { bot?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-play-'));
  const link = path.join(dir, 'node_modules');
  symlinkSync(modules, link, 'junction');
  try {
    writeFileSync(path.join(dir, 'package.json'), '{}');
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>t</title><body>${body}`);
    return await play(dir, { config: { static: '.', flows: [{ name: 'a', steps: [{ expect: 'Merhaba' }] }], ...config }, bot: o.bot ?? false });
  } finally {
    unlinkSync(link); // the link only, never what it points to
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
const COUNTER = "<h1>Merhaba</h1><p id=n>Başlangıç 0</p><button onclick=\"n.textContent='Başlangıç '+(++i);KEEP\">Başla</button><script>let i=+(localStorage.i??0);n.textContent='Başlangıç '+i</script>";
const steps: PlayConfig['flows'] = [{ name: 'say', steps: [{ tap: 'Başla' }, { expect: 'Başlangıç 1' }, { shot: 'bir' }, { keeps: '#n' }] }];

test('a healthy app passes on phone and desktop, with pictures; the exact button wins over similar text', { skip }, async () => {
  const r = await site(COUNTER.replace('KEEP', 'localStorage.i=i'), { flows: steps, bot: { taps: 15, seeds: 1 } }, { bot: true });
  assert.deepEqual(r.problems, []);
  assert.equal(r.shots.length, 4);
  assert.equal(r.taps, 30);
});

test('a button that reloads the page is not a blank screen', { skip }, async () => {
  const r = await site("<h1>Merhaba</h1><script>const b=document.createElement('button');b.textContent='Yenile';b.onclick=()=>location.reload();const t=Date.now();while(Date.now()-t<150);document.body.append(b)</script>", { bot: { taps: 12, seeds: 1 } }, { bot: true });
  assert.deepEqual(r.problems, []);
});

test('data lost on reload is found', { skip }, async () => {
  const r = await site(COUNTER.replace('KEEP', ''), { flows: steps });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /lost after reload: #n was "Başlangıç 1", now "Başlangıç 0"/);
});

test('script errors, failed requests and sideways scrolling are found', { skip }, async () => {
  const r = await site("<h1>Merhaba</h1><div style='width:700px'>geniş</div><img src='yok.png' alt='x'><script>setTimeout(()=>{throw new Error('patladı')},50)</script>", {});
  const all = r.problems.join('\n');
  assert.match(all, /telefon · a: the page is \d+ px wider/);
  assert.doesNotMatch(all, /masaustu · a: the page is/);
  assert.match(all, /error: patladı/);
  assert.match(all, /request failed: 404 \/yok\.png/);
});

const PNG = `<img alt="paylaşım resmi" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" style="STYLE">`;
const pic = (style: string) => PNG.replace('STYLE', style);

test('a picture or text that is cut, squeezed or out of reach is found; what is hidden on purpose is not', { skip }, async () => {
  const bad = await site(`<style>body{margin:0;overflow-x:hidden}</style><h1>Merhaba</h1>
    <div style="overflow:hidden">${pic('width:900px;height:900px')}</div>${pic('width:200px;height:90px;position:relative')}
    <div style="width:120px;overflow:hidden;white-space:nowrap">Kutusuna sığmayan uzun bir cümle</div>
    <button style="position:fixed;bottom:-30px;left:10px;width:90px;height:50px">Gönder</button>`, {});
  const all = bad.problems.join('\n');
  assert.match(all, /telefon · a: picture "paylaşım resmi" is cut by the frame/, 'wider than the screen itself: no frame makes that right');
  assert.match(all, /picture "paylaşım resmi" is squeezed out of shape/);
  assert.match(all, /text "Kutusuna sığmayan uzun bir cümle" is cut at the side by the frame/);
  assert.match(all, /control "Gönder" is partly out of reach/);

  const good = await site(`<style>body{margin:0}@keyframes k{to{transform:translateX(-90%)}}</style><h1>Merhaba</h1>
    <div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Kısaltılması istenen uzun bir cümle</div>
    <div style="overflow-x:auto;white-space:nowrap;width:300px">${pic('width:250px;height:250px')}${pic('width:250px;height:250px')}<span>kaydırınca görünen yazı</span></div>
    <div style="position:relative;height:100px;overflow:hidden"><img alt="" src="${/src="([^"]+)"/.exec(PNG)![1]}" style="position:absolute;left:-50px;top:-50px;width:900px;height:900px"></div>
    <div style="position:fixed;left:-300px;top:0;width:300px">Kapalı menü<button>Ayarlar</button></div>
    <div style="overflow:hidden"><div style="display:flex;gap:8px;width:2000px;transform:translateX(-120px)">${'<div style="flex:0 0 300px"><b>Kaydırılan kart başlığı</b><br>'.concat(pic('width:300px;height:300px'), '<br><button style="width:280px">Kartı seç</button></div>').repeat(6)}</div></div>
    <div style="max-height:0;overflow:hidden">Kapalı bölüm</div>
    <div style="overflow:hidden;width:200px;white-space:nowrap"><span style="display:inline-block;animation:k 9s linear infinite">Kayan yazı burada akıp gidiyor işte</span></div>
    <span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">Yalnız ekran okuyucu</span>
    <p style="line-height:.9;overflow:hidden">Sıkışık satır ğüşç</p><div style="height:1500px"></div><button>En altta</button>`, {});
  assert.deepEqual(good.problems, []);
});

test('the bot finds a dead end and a hidden crash; a blank page is found', { skip }, async () => {
  const dead = await site("<h1>Merhaba</h1><button onclick='this.remove()'>Kapat</button>", { bot: { taps: 5, seeds: 1 } }, { bot: true });
  assert.match(dead.problems.join('\n'), /dead end: nothing to press after Kapat/);
  const crash = await site("<h1>Merhaba</h1><button>A</button><button onclick='yok.x()'>B</button>", { bot: { taps: 20, seeds: 1 } }, { bot: true });
  assert.match(crash.problems.join('\n'), /rastgele 1: error: yok is not defined/);
  const blank = await site('', {});
  assert.match(blank.problems.join('\n'), /the screen is blank/);
});

test('the robot never writes to an outside service or leaves the app', { skip }, async () => {
  const r = await site("<h1>Merhaba</h1><a href='https://example.com/'>Dış</a><button onclick=\"fetch('https://example.com/api',{method:'POST'}).catch(()=>{})\">Gönder</button>", { flows: [{ name: 'a', steps: [{ tap: 'Gönder' }, { tap: 'Dış' }, { expect: 'Merhaba' }] }] });
  assert.deepEqual(r.problems, []);
  assert.match(r.notes.join('\n'), /write to example\.com was blocked/);
  assert.match(r.notes.join('\n'), /link leaves the app: example\.com/);
});

test('another service on this machine is closed to the app under test unless it is named', { skip }, async () => {
  const hits: string[] = [];
  const seen = () => hits; // read through a call: the checker takes an array found empty once for always empty
  const other = createServer((q, s) => { hits.push(q.method!); s.setHeader('access-control-allow-origin', '*'); s.end('ok'); });
  await new Promise<void>((d) => other.listen(0, '127.0.0.1', d));
  const host = `127.0.0.1:${(other.address() as { port: number }).port}`;
  const body = `<h1>Merhaba</h1><script>fetch('http://${host}/',{method:'POST'}).catch(()=>{});new WebSocket('ws://${host}/')</script>`;
  try {
    const shut = await site(body, {});
    assert.deepEqual(seen(), []);
    assert.match(shut.notes.join('\n'), /another local service was blocked/);
    assert.match(shut.notes.join('\n'), /live connection to .* was blocked/);
    await site(body, { allowWritesTo: [host] });
    assert.ok(hits.includes('POST'));
  } finally { other.closeAllConnections(); other.close(); }
});

test('files outside the project are not served', { skip }, async () => {
  await assert.rejects(site('<h1>Merhaba</h1>', { static: '..' }), /outside the project/);
});

test('a start command that leaves its server behind is cleaned up', { skip }, async () => {
  // The launcher starts a detached server on the given port, then ends.
  const server = "require('http').createServer((q,s)=>{s.setHeader('content-type','text/html');s.end('<title>t</title><h1>Merhaba</h1>'+process.pid)}).listen(process.env.PORT,'127.0.0.1')";
  const launcher = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(server)}],{detached:true,stdio:'ignore',windowsHide:true});c.unref();require('fs').writeFileSync('pid',String(c.pid));setTimeout(()=>{},1500)`;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-play-'));
  symlinkSync(modules, path.join(dir, 'node_modules'), 'junction');
  try {
    writeFileSync(path.join(dir, 'package.json'), '{}');
    const r = await play(dir, { bot: false, config: { start: { cmd: process.execPath, args: ['-e', launcher] }, flows: [{ name: 'a', steps: [{ wait: 2500 }, { expect: 'Merhaba' }] }] } });
    assert.deepEqual(r.problems, []);
    const pid = Number(readFileSync(path.join(dir, 'pid'), 'utf8'));
    await new Promise((d) => setTimeout(d, 300));
    assert.throws(() => process.kill(pid, 0), 'the left-behind server is gone');
  } finally {
    unlinkSync(path.join(dir, 'node_modules'));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('the play file is checked, locked and becomes a gate', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-play-'));
  const put = (c: unknown) => writeFileSync(path.join(dir, 'proofmill.play.json'), JSON.stringify(c));
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
    assert.deepEqual(loadGates(dir).map((g) => g.kind), ['test']);
    put({ static: '.', flows: [{ name: 'a', steps: [{ tap: 'x' }] }] });
    assert.throws(() => loadPlay(dir), /checks nothing/);
    put({ static: '.', open: '//evil.example', flows: [{ name: 'a', steps: [{ expect: 'x' }] }] });
    assert.throws(() => loadPlay(dir), /must be a path/);
    put({ flows: [] });
    assert.throws(() => loadPlay(dir), /either "start"/);
    assert.deepEqual(loadGates(dir).map((g) => g.kind), ['test', 'play']);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    assert.ok(protectedFiles(dir).includes('proofmill.play.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('too many words on one screen are a problem, and places made for reading are not counted', { skip }, async () => {
  const long = Array.from({ length: 30 }, (_, i) => `kelime${i}`).join(' ');
  const r = await site(`<h1>Merhaba</h1><p>${long}</p><article>${long}</article>`, { words: { max: 20, allow: ['article'] } });
  assert.match(r.problems.join('\n'), /too much to read: 31 words/);
  assert.deepEqual((await site(`<h1>Merhaba</h1><article>${long}</article>`, { words: { max: 20, allow: ['article'] } })).problems, []);
});

test('a flow can make the network slow, failing or absent, and what the app does then is what counts', { skip }, async () => {
  const app = (bad: string) => `<h1>Merhaba</h1><button onclick="p.textContent='Bekle';fetch('/index.html').then(r=>{if(!r.ok)throw 0;p.textContent='Geldi'})${bad}">Getir</button><p id=p>Boş</p>`;
  const flows = ['slow', 'fail', 'offline'].map((net) => ({ name: net, steps: [{ net }, { tap: 'Getir' }, { expect: net === 'slow' ? 'Bekle' : 'Olmadı' }] })) as PlayConfig['flows'];
  assert.deepEqual((await site(app(".catch(()=>p.textContent='Olmadı')"), { flows })).problems, []);
  assert.match((await site(app(''), { flows: flows.slice(1, 2) })).problems.join('\n'), /fail/);
});
