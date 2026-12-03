import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicar } from '../publicar.mjs';

const AHORA = Date.parse('2026-12-02T22:05:00Z');
const ENV = { IG_TUPE_TOKEN: 'tok-tupe', IG_TUPE_ID: '111', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_CLAVE: 'srv' };
const CUENTAS = { tupe: 'tupe.app' };
const item = (o = {}) => ({ clave: 'tupe-2026-12-02', marca: 'tupe', cuando: '2026-12-02T22:00:00.000Z', video: 'tupe/a/reel.mp4', portada: 'tupe/a/portada.png', texto: 'Hola @tupe.app', ...o });

// Graph API falsa: registra cada llamada y responde como Instagram.
function graphFalso({ usuario = 'tupe.app', estados = ['IN_PROGRESS', 'FINISHED'] } = {}) {
  const llamadas = [];
  let i = 0;
  const f = async (url, op = {}) => {
    const u = new URL(url);
    llamadas.push({ url: u, metodo: op.method || 'GET', cuerpo: op.body ? Object.fromEntries(new URLSearchParams(op.body)) : null, headers: op.headers });
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    if (u.pathname.startsWith('/storage/v1/object/sign/')) return json({ signedURL: `/object/sign/${u.pathname.split('/sign/')[1]}?token=t` });
    if (u.pathname.endsWith('/media') && op.method === 'POST') return json({ id: 'cont-1' });
    if (u.pathname.endsWith('/cont-1')) return json({ status_code: estados[Math.min(i++, estados.length - 1)] });
    if (u.pathname.endsWith('/media_publish')) return json({ id: 'post-9' });
    if (u.pathname.endsWith('/post-9')) return json({ permalink: 'https://www.instagram.com/reel/XYZ/' });
    if (u.pathname === '/v23.0/111') return json({ username: usuario });
    return { ok: false, status: 404, json: async () => ({ error: { message: 'no' } }) };
  };
  return { f, llamadas };
}
const op = (g, extra = {}) => ({ ahora: AHORA, env: ENV, cuentas: CUENTAS, fetch: g.f, esperar: async () => {}, ...extra });

test('publica un reel vencido: contenedor REELS, espera FINISHED, publica y lo anota', async () => {
  const g = graphFalso();
  const r = await publicar([item()], [], op(g));
  assert.deepEqual(r.publicados.map((p) => [p.clave, p.media]), [['tupe-2026-12-02', 'post-9']]);
  assert.equal(r.publicados[0].permalink, 'https://www.instagram.com/reel/XYZ/');
  assert.deepEqual(r.avisos, []);
  const cont = g.llamadas.find((l) => l.url.pathname === '/v23.0/111/media');
  assert.equal(cont.cuerpo.media_type, 'REELS');
  assert.equal(cont.cuerpo.caption, 'Hola @tupe.app');
  assert.match(cont.cuerpo.video_url, /^https:\/\/x\.supabase\.co\/storage\/v1\/object\/sign\/oficina\/tupe\/a\/reel\.mp4\?token=t$/);
  assert.match(cont.cuerpo.cover_url, /portada\.png/);
  assert.equal(cont.cuerpo.access_token, 'tok-tupe');
  const firma = g.llamadas.find((l) => l.url.pathname.includes('/sign/'));
  assert.equal(firma.headers.authorization, 'Bearer srv');
  assert.ok(g.llamadas.findIndex((l) => l.url.pathname.endsWith('/media_publish')) > g.llamadas.findIndex((l) => l.url.pathname.endsWith('/cont-1')));
});

test('la misma clave dos veces se publica una sola vez', async () => {
  const g = graphFalso();
  const r = await publicar([item(), item()], [], op(g));
  assert.equal(r.publicados.length, 1);
  const g2 = graphFalso();
  const r2 = await publicar([item()], r.publicados, op(g2));
  assert.equal(r2.publicados.length, 1);
  assert.equal(g2.llamadas.length, 0);
});

test('un ítem con cuando en el futuro no se toca', async () => {
  const g = graphFalso();
  const r = await publicar([item({ cuando: '2026-12-04T22:00:00.000Z' })], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.equal(g.llamadas.length, 0);
});

test('si la cuenta del secreto no es la de la marca, no publica y avisa', async () => {
  const g = graphFalso({ usuario: 'canova.app' });
  const r = await publicar([item()], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.match(r.avisos[0], /tupe.*canova\.app/);
  assert.ok(!g.llamadas.some((l) => l.url.pathname.endsWith('/media')));
});

test('marca sin secretos o desconocida: avisa y no publica', async () => {
  const g = graphFalso();
  const r = await publicar([item({ marca: 'caudal', clave: 'c1' }), item({ marca: '../x', clave: 'c2' })], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.equal(r.avisos.length, 2);
  assert.equal(g.llamadas.length, 0);
});

test('si Instagram rechaza el video (ERROR), avisa, no publica y el siguiente sigue', async () => {
  const g = graphFalso({ estados: ['ERROR'] });
  const r = await publicar([item()], [], op(g));
  assert.equal(r.publicados.length, 0);
  assert.match(r.avisos[0], /ERROR/);
  assert.ok(!g.llamadas.some((l) => l.url.pathname.endsWith('/media_publish')));
});

test('el token no aparece en ningún aviso', async () => {
  const g = graphFalso({ estados: ['ERROR'] });
  const r = await publicar([item()], [], op(g));
  assert.ok(!r.avisos.join(' ').includes('tok-tupe'));
});

test('el token se verifica contra la cuenta de Instagram de la marca en graph.facebook.com', async () => {
  const g = graphFalso();
  await publicar([item()], [], op(g));
  const v = g.llamadas[0];
  assert.equal(v.url.origin + v.url.pathname, 'https://graph.facebook.com/v23.0/111');
  assert.equal(v.url.searchParams.get('fields'), 'username');
});

test('medir: solo reels de 7 a 35 días, con el token de SU marca, y guarda las métricas', async () => {
  const { medir } = await import('../publicar.mjs');
  const llamadas = [];
  const f = async (url) => {
    const u = new URL(url); llamadas.push(u);
    return { ok: true, status: 200, json: async () => ({ data: [{ name: 'views', values: [{ value: 1200 }] }, { name: 'saved', values: [{ value: 14 }] }, { name: 'ig_reels_avg_watch_time', total_value: { value: 9100 } }] }) };
  };
  const dia = 86_400_000;
  const pub = (clave, dias, marca = 'tupe') => ({ clave, marca, media: `m-${clave}`, publicado: new Date(AHORA - dias * dia).toISOString() });
  const r = await medir([pub('nuevo', 3), pub('justo', 7), pub('viejo', 40), pub('otra', 10, 'caudal')], {}, { ahora: AHORA, env: ENV, cuentas: CUENTAS, fetch: f });
  assert.deepEqual(Object.keys(r.metricas), ['justo']);
  assert.deepEqual(r.metricas.justo.valores, { views: 1200, saved: 14, ig_reels_avg_watch_time: 9100 });
  assert.equal(r.metricas.justo.dias, 7);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].pathname, '/v23.0/m-justo/insights');
  assert.equal(llamadas[0].searchParams.get('access_token'), 'tok-tupe');
  assert.match(r.avisos[0], /caudal/);
});

test('medir: si Instagram falla, avisa sin el token y conserva lo medido antes', async () => {
  const { medir } = await import('../publicar.mjs');
  const f = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'tok-tupe inválido' } }) });
  const previo = { justo: { marca: 'tupe', dias: 7, valores: { views: 5 } } };
  const p = { clave: 'justo', marca: 'tupe', media: 'm', publicado: new Date(AHORA - 14 * 86_400_000).toISOString() };
  const r = await medir([p], previo, { ahora: AHORA, env: ENV, cuentas: CUENTAS, fetch: f });
  assert.deepEqual(r.metricas.justo, previo.justo);
  assert.ok(!r.avisos[0].includes('tok-tupe'));
});

test('verificar: dice qué marca está bien y cuál tiene el token de otra cuenta, sin mostrar tokens', async () => {
  const { verificar } = await import('../publicar.mjs');
  const env = { ...ENV, IG_CANOVA_TOKEN: 'tok-canova', IG_CANOVA_ID: '222' };
  const f = async (url) => {
    const u = new URL(url);
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    if (u.pathname === '/v23.0/111') return json({ username: 'tupe.app' });
    if (u.pathname === '/v23.0/222') return json({ username: 'tupe.app' });
    if (u.pathname.endsWith('/content_publishing_limit')) return json({ data: [{ quota_usage: 0, config: { quota_total: 100 } }] });
    return { ok: false, status: 404, json: async () => ({ error: { message: 'no' } }) };
  };
  const r = await verificar({ env, cuentas: { tupe: 'tupe.app', canova: 'canova.app', taival: 'taival.app' }, fetch: f });
  assert.deepEqual(r.ok, ['tupe: @tupe.app, publicaciones usadas hoy 0 de 100']);
  assert.equal(r.avisos.length, 2);
  assert.match(r.avisos[0], /canova.*tupe\.app/);
  assert.match(r.avisos[1], /taival.*faltan/);
  assert.ok(!r.avisos.join(' ').includes('tok-'));
});

test('secretos con salto de línea o BOM se limpian antes de usarlos', async () => {
  const g = graphFalso();
  await publicar([item()], [], op(g, { env: { ...ENV, IG_TUPE_TOKEN: '\uFEFFtok-tupe\r\n', IG_TUPE_ID: ' 111\n' } }));
  const cont = g.llamadas.find((l) => l.url.pathname === '/v23.0/111/media');
  assert.equal(cont.cuerpo.access_token, 'tok-tupe');
});

test('sin Supabase: toma el video del repositorio y frena si el archivo no está subido', async () => {
  const env = { IG_TUPE_TOKEN: 'tok-tupe', IG_TUPE_ID: '111', GITHUB_REPOSITORY: 'gonsett/oficina-publicador' };
  const vistos = [];
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  const hacer = (falta) => async (url, op = {}) => {
    const u = new URL(url);
    if (u.host === 'raw.githubusercontent.com') { vistos.push(u.pathname); return { ok: !u.pathname.includes(falta), status: u.pathname.includes(falta) ? 404 : 200, json: async () => ({}) }; }
    if (u.pathname === '/v23.0/111') return json({ username: 'tupe.app' });
    if (u.pathname === '/v23.0/111/media') { const c = Object.fromEntries(new URLSearchParams(op.body)); vistos.push(c.video_url); return json({ id: 'c1' }); }
    if (u.pathname === '/v23.0/c1') return json({ status_code: 'FINISHED' });
    if (u.pathname === '/v23.0/111/media_publish') return json({ id: 'm1' });
    return { ok: false, status: 404, json: async () => ({ error: { message: 'no' } }) };
  };
  const it = { clave: 'k1', marca: 'tupe', cuando: '2026-01-01T00:00:00Z', video: 'tupe/r1/reel.mp4', portada: 'tupe/r1/portada.jpg', texto: 'x' };
  const ok = await publicar([it], [], { ahora: Date.parse('2026-01-01T00:05:00Z'), env, cuentas: { tupe: 'tupe.app' }, fetch: hacer('nada'), esperar: async () => {} });
  assert.equal(ok.publicados.length, 1);
  assert.ok(vistos.includes('https://raw.githubusercontent.com/gonsett/oficina-publicador/main/medios/tupe/r1/reel.mp4'));
  const mal = await publicar([it], [], { ahora: Date.parse('2026-01-01T00:05:00Z'), env, cuentas: { tupe: 'tupe.app' }, fetch: hacer('reel.mp4'), esperar: async () => {} });
  assert.equal(mal.publicados.length, 0);
  assert.match(mal.avisos[0], /no está subido/);
});
