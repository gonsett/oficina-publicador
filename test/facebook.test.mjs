import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicar, claveRed, redesDe } from '../publicar.mjs';

const AHORA = Date.parse('2026-12-04T15:35:00Z');
const ENV = { IG_TUPE_TOKEN: 'tok-tupe', IG_TUPE_ID: '111' };
const CUENTAS = { tupe: 'tupe.app' };
const item = (o = {}) => ({ clave: 'tupe-a', marca: 'tupe', cuando: '2026-12-04T15:30:00.000Z', video: 'tupe/a/reel.mp4', portada: 'tupe/a/portada.png', texto: 'Hola', redes: ['instagram', 'facebook'], ...o });

// Graph API falsa con Instagram y la página de Facebook vinculada (página 555 ↔ Instagram 111).
function graphFalso({ igDePagina = '111', estadoFb = 'ready', fallaIg = false } = {}) {
  const llamadas = [];
  const f = async (url, op = {}) => {
    const u = new URL(url);
    llamadas.push({ url: u, metodo: op.method || 'GET', cuerpo: op.body ? Object.fromEntries(new URLSearchParams(op.body)) : null, headers: op.headers || {} });
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    if (op.method === 'HEAD') return { ok: true, status: 200, json: async () => ({}) };
    if (u.pathname === '/v23.0/111') return json({ username: 'tupe.app' });
    if (u.pathname === '/v23.0/111/media') return fallaIg ? { ok: false, status: 400, json: async () => ({ error: { message: 'mal' } }) } : json({ id: 'cont-1' });
    if (u.pathname === '/v23.0/cont-1') return json({ status_code: 'FINISHED' });
    if (u.pathname === '/v23.0/111/media_publish') return json({ id: 'post-9' });
    if (u.pathname === '/v23.0/post-9') return json({ permalink: 'https://www.instagram.com/reel/XYZ/' });
    if (u.pathname === '/v23.0/me') return json({ id: '555', name: 'Tupé', instagram_business_account: { id: igDePagina } });
    if (u.pathname === '/v23.0/555/video_reels') {
      const b = Object.fromEntries(new URLSearchParams(op.body));
      return json(b.upload_phase === 'start' ? { video_id: 'v77', upload_url: 'https://rupload.facebook.com/video-upload/v23.0/v77' } : { success: true });
    }
    if (u.hostname === 'rupload.facebook.com') return json({ success: true });
    if (u.pathname === '/v23.0/v77') return json({ status: { video_status: estadoFb } });
    return { ok: false, status: 404, json: async () => ({ error: { message: 'no' } }) };
  };
  return { f, llamadas };
}
const op = (g) => ({ ahora: AHORA, env: ENV, cuentas: CUENTAS, fetch: g.f, esperar: async () => {}, intentos: 3 });

test('sin redes sale solo en Instagram, con la clave sola (lo viejo sigue igual)', () => {
  assert.deepEqual(redesDe({}), ['instagram']);
  assert.equal(claveRed('x', 'instagram'), 'x');
  assert.equal(claveRed('x', 'facebook'), 'x@facebook');
});

test('un ítem con instagram y facebook sale en las dos y se anota una vez por red', async () => {
  const g = graphFalso();
  const r = await publicar([item()], [], op(g));
  assert.deepEqual(r.avisos, []);
  assert.deepEqual(r.publicados.map((p) => [p.red, p.media]), [['instagram', 'post-9'], ['facebook', 'v77']]);
  assert.equal(r.publicados[1].permalink, 'https://www.facebook.com/reel/v77');
  const sube = g.llamadas.find((l) => l.url.hostname === 'rupload.facebook.com');
  assert.equal(sube.headers.authorization, 'OAuth tok-tupe');
  assert.equal(sube.headers.file_url, 'https://raw.githubusercontent.com/gonsett/oficina-publicador/main/medios/tupe/a/reel.mp4');
  const fin = g.llamadas.find((l) => l.cuerpo?.upload_phase === 'finish');
  assert.equal(fin.cuerpo.video_state, 'PUBLISHED');
  assert.equal(fin.cuerpo.description, 'Hola');
  // Segunda corrida: no repite ninguna de las dos.
  const g2 = graphFalso();
  const r2 = await publicar([item()], r.publicados, op(g2));
  assert.equal(r2.publicados.length, 2);
  assert.equal(g2.llamadas.length, 0);
});

test('lo ya publicado en Instagram con el formato viejo no se repite y Facebook igual sale', async () => {
  const g = graphFalso();
  const r = await publicar([item()], [{ clave: 'tupe-a', marca: 'tupe', media: 'old' }], op(g));
  assert.deepEqual(r.publicados.slice(1).map((p) => p.red), ['facebook']);
  assert.ok(!g.llamadas.some((l) => l.url.pathname === '/v23.0/111/media'));
});

test('si la página no es la vinculada al Instagram de la marca, Facebook no publica y avisa', async () => {
  const g = graphFalso({ igDePagina: '999' });
  const r = await publicar([item({ redes: ['facebook'] })], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.match(r.avisos[0], /facebook.*no es la vinculada/);
  assert.ok(!g.llamadas.some((l) => l.url.pathname.endsWith('/video_reels')));
});

test('si falla Instagram, Facebook sale igual; si Facebook da error, avisa sin el token', async () => {
  const g = graphFalso({ fallaIg: true, estadoFb: 'error' });
  const r = await publicar([item()], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.equal(r.avisos.length, 2);
  assert.ok(r.avisos.every((a) => !a.includes('tok-tupe')));
  const g2 = graphFalso({ fallaIg: true });
  const r2 = await publicar([item()], [], op(g2));
  assert.deepEqual(r2.publicados.map((p) => p.red), ['facebook']);
});

test('una red desconocida avisa y no toca nada', async () => {
  const g = graphFalso();
  const r = await publicar([item({ redes: ['tiktok'] })], [], op(g));
  assert.match(r.avisos[0], /red no soportada: tiktok/);
  assert.equal(g.llamadas.length, 0);
});

test('una marca:red pausada no se toca; las demás redes siguen', async () => {
  const g = graphFalso();
  const r = await publicar([item()], [], { ...op(g), pausas: ['tupe:facebook'] });
  assert.deepEqual(r.publicados.map((p) => p.red), ['instagram']);
  assert.ok(!g.llamadas.some((l) => l.url.pathname === '/v23.0/me'));
});

test('lo que pasó más de un día de su hora se anota como omitido y no sale tarde', async () => {
  const g = graphFalso();
  const r = await publicar([item({ cuando: '2026-12-02T15:30:00.000Z' })], [], op(g));
  assert.deepEqual(r.publicados.map((p) => [p.red, p.omitido]), [['instagram', true], ['facebook', true]]);
  assert.equal(g.llamadas.length, 0);
});

test('tras 3 fallas seguidas queda como fallido con el motivo y no se reintenta más', async () => {
  let fallas = {};
  let publicados = [];
  for (let i = 0; i < 3; i++) {
    const r = await publicar([item({ redes: ['instagram'] })], publicados, { ...op(graphFalso({ fallaIg: true })), fallas });
    fallas = r.fallas; publicados = r.publicados;
  }
  assert.equal(publicados.length, 1);
  assert.equal(publicados[0].fallido, true);
  assert.match(publicados[0].error, /mal/);
  assert.deepEqual(fallas, {});
  const g = graphFalso();
  await publicar([item({ redes: ['instagram'] })], publicados, { ...op(g), fallas });
  assert.equal(g.llamadas.length, 0);
});

test('una falla y después sale bien: el contador se borra', async () => {
  const r1 = await publicar([item({ redes: ['instagram'] })], [], op(graphFalso({ fallaIg: true })));
  assert.deepEqual(r1.fallas, { 'tupe-a': 1 });
  const r2 = await publicar([item({ redes: ['instagram'] })], r1.publicados, { ...op(graphFalso()), fallas: r1.fallas });
  assert.deepEqual(r2.fallas, {});
  assert.equal(r2.publicados[0].media, 'post-9');
});
