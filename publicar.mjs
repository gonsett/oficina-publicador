// Publicador de la oficina de contenido: sube a Instagram los reels aprobados cuando les llega la hora.
// Corre en GitHub Actions. Cada marca usa SOLO su propio token (IG_<MARCA>_TOKEN / IG_<MARCA>_ID):
// el token de la página de Facebook vinculada a su Instagram (no vence, así que no hay que renovarlo).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GRAPH = 'https://graph.facebook.com';
export const VERSION = 'v23.0';
export const BALDE = 'oficina';
const DIA_MS = 86_400_000;
const MARCA = /^[a-z]{2,20}$/;

// Limpia espacios, saltos de línea y marcas invisibles (BOM) que a veces se cuelan al guardar el secreto.
const sinBasura = (v) => (typeof v === 'string' ? v.replace(/[﻿\s]/g, '') : v) || undefined;
const secretos = (env, marca) => ({ token: sinBasura(env[`IG_${marca.toUpperCase()}_TOKEN`]), id: sinBasura(env[`IG_${marca.toUpperCase()}_ID`]) });

// Saca cualquier token o clave de un texto antes de mostrarlo.
function limpiar(texto, env) {
  let s = String(texto);
  for (const [k, v] of Object.entries(env)) if (/TOKEN|CLAVE/.test(k) && v && v.length >= 4) s = s.split(v).join('***');
  return s;
}

async function pedir(fetch, url, op = {}) {
  const r = await fetch(url, op);
  let cuerpo = {};
  try { cuerpo = await r.json(); } catch { /* sin cuerpo */ }
  if (!r.ok || cuerpo.error) throw new Error(`${r.status} ${cuerpo.error?.message || 'sin detalle'}`);
  return cuerpo;
}

const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });

// URL firmada de Supabase Storage, válida una hora: Instagram baja el video de ahí.
async function firmar(fetch, env, ruta) {
  const r = await pedir(fetch, `${env.SUPABASE_URL}/storage/v1/object/sign/${BALDE}/${ruta}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.SUPABASE_CLAVE}`, apikey: env.SUPABASE_CLAVE, 'content-type': 'application/json' },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  return `${env.SUPABASE_URL}/storage/v1${r.signedURL}`;
}

// Sin Supabase, los videos viven en este mismo repositorio (público) en medios/<marca>/...: Instagram los baja
// del enlace directo de GitHub. Antes de mandarlo se comprueba que el archivo esté subido de verdad.
export const REPO = 'gonsett/oficina-publicador';
async function enlace(fetch, env, ruta) {
  if (env.SUPABASE_URL && env.SUPABASE_CLAVE) return firmar(fetch, env, ruta);
  const url = `https://raw.githubusercontent.com/${env.GITHUB_REPOSITORY || REPO}/main/medios/${ruta}`;
  const r = await fetch(url, { method: 'HEAD' });
  if (!r.ok) throw new Error(`el archivo medios/${ruta} no está subido al repositorio (${r.status})`);
  return url;
}

async function publicarUno(it, { env, cuentas, fetch, esperar, intentos }) {
  if (!MARCA.test(it.marca || '') || !cuentas[it.marca]) throw new Error('marca desconocida');
  const { token, id } = secretos(env, it.marca);
  if (!token || !id) throw new Error(`faltan los secretos IG_${it.marca.toUpperCase()}_TOKEN / _ID`);
  for (const r of [it.video, it.portada]) {
    if (typeof r !== 'string' || !r.startsWith(`${it.marca}/`) || r.includes('..')) throw new Error(`ruta fuera de la marca: ${r}`);
  }
  // El token tiene que ser de la cuenta de ESTA marca: nunca publicar Tupé en la cuenta de otra.
  const yo = await pedir(fetch, `${GRAPH}/${VERSION}/${id}?${new URLSearchParams({ fields: 'username', access_token: token })}`);
  if (yo.username !== cuentas[it.marca]) throw new Error(`el token de ${it.marca} es de la cuenta ${yo.username}, no de ${cuentas[it.marca]}`);

  const [video, portada] = [await enlace(fetch, env, it.video), await enlace(fetch, env, it.portada)];
  const cont = await pedir(fetch, `${GRAPH}/${VERSION}/${id}/media`, form({
    media_type: 'REELS', video_url: video, cover_url: portada, caption: it.texto || '', share_to_feed: 'true', access_token: token,
  }));
  for (let i = 0; ; i++) {
    const e = await pedir(fetch, `${GRAPH}/${VERSION}/${cont.id}?${new URLSearchParams({ fields: 'status_code', access_token: token })}`);
    if (e.status_code === 'FINISHED') break;
    if (e.status_code === 'ERROR' || e.status_code === 'EXPIRED') throw new Error(`Instagram no aceptó el video (${e.status_code})`);
    if (i >= intentos) throw new Error('Instagram tardó demasiado en procesar el video');
    await esperar(10_000);
  }
  const pub = await pedir(fetch, `${GRAPH}/${VERSION}/${id}/media_publish`, form({ creation_id: cont.id, access_token: token }));
  // El enlace público del reel, para verlo desde la sala de proyección. Si no llega, el reel igual ya salió.
  let permalink = null;
  try {
    const p = await pedir(fetch, `${GRAPH}/${VERSION}/${pub.id}?${new URLSearchParams({ fields: 'permalink', access_token: token })}`);
    if (typeof p.permalink === 'string' && p.permalink.startsWith('https://www.instagram.com/')) permalink = p.permalink;
  } catch { /* sin enlace */ }
  return { media: pub.id, permalink };
}

// agenda: [{clave, marca, cuando, video, portada, texto}]; previos: lo ya publicado.
// Devuelve {publicados (previos + nuevos), avisos}. alPublicar se llama apenas sale cada uno, para guardarlo enseguida.
export async function publicar(agenda, previos, { ahora = Date.now(), env = process.env, cuentas, fetch = globalThis.fetch, esperar = (ms) => new Promise((r) => setTimeout(r, ms)), intentos = 30, alPublicar = () => {} } = {}) {
  const publicados = [...previos];
  const hechas = new Set(previos.map((p) => p.clave));
  const avisos = [];
  for (const it of agenda) {
    if (!it?.clave || hechas.has(it.clave)) continue;
    const t = Date.parse(it.cuando);
    if (!Number.isFinite(t) || t > ahora) continue;
    hechas.add(it.clave);
    try {
      const { media, permalink } = await publicarUno(it, { env, cuentas, fetch, esperar, intentos });
      const p = { clave: it.clave, marca: it.marca, cuando: it.cuando, media, permalink, publicado: new Date(ahora).toISOString() };
      publicados.push(p);
      alPublicar(publicados);
    } catch (e) {
      avisos.push(limpiar(`${it.clave} (${it.marca}): ${e.message}`, env));
    }
  }
  return { publicados, avisos };
}

// Métricas de cada reel para el análisis semanal: solo los que tienen entre 7 y 35 días, cada uno con el token de SU marca.
export const METRICAS = ['views', 'reach', 'saved', 'shares', 'comments', 'likes', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'];
export async function medir(publicados, previas, { ahora = Date.now(), env = process.env, cuentas, fetch = globalThis.fetch } = {}) {
  const metricas = { ...previas };
  const avisos = [];
  for (const p of publicados) {
    const dias = Math.floor((ahora - Date.parse(p.publicado)) / DIA_MS);
    if (!(dias >= 7 && dias <= 35) || !p.media) continue;
    try {
      if (!MARCA.test(p.marca || '') || !cuentas[p.marca]) throw new Error('marca desconocida');
      const { token } = secretos(env, p.marca);
      if (!token) throw new Error(`falta el secreto IG_${p.marca.toUpperCase()}_TOKEN`);
      const r = await pedir(fetch, `${GRAPH}/${VERSION}/${p.media}/insights?${new URLSearchParams({ metric: METRICAS.join(','), access_token: token })}`);
      const valores = {};
      for (const d of r.data || []) valores[d.name] = d.total_value?.value ?? d.values?.[0]?.value ?? null;
      metricas[p.clave] = { marca: p.marca, media: p.media, publicado: p.publicado, medido: new Date(ahora).toISOString(), dias, valores };
    } catch (e) {
      avisos.push(limpiar(`no pude medir ${p.clave} (${p.marca}): ${e.message}`, env));
    }
  }
  return { metricas, avisos };
}

// Revisa que cada marca tenga su token y que sea de SU cuenta de Instagram, y que pueda publicar. No publica nada.
export async function verificar({ env = process.env, cuentas, fetch = globalThis.fetch } = {}) {
  const ok = [];
  const avisos = [];
  for (const marca of Object.keys(cuentas)) {
    try {
      if (!MARCA.test(marca)) throw new Error('marca desconocida');
      const { token, id } = secretos(env, marca);
      if (!token || !id) throw new Error(`faltan los secretos IG_${marca.toUpperCase()}_TOKEN / _ID`);
      const yo = await pedir(fetch, `${GRAPH}/${VERSION}/${id}?${new URLSearchParams({ fields: 'username', access_token: token })}`);
      if (yo.username !== cuentas[marca]) throw new Error(`es de la cuenta ${yo.username}, no de ${cuentas[marca]}`);
      const lim = await pedir(fetch, `${GRAPH}/${VERSION}/${id}/content_publishing_limit?${new URLSearchParams({ fields: 'quota_usage,config', access_token: token })}`);
      const l = lim.data?.[0] || {};
      ok.push(`${marca}: @${yo.username}, publicaciones usadas hoy ${l.quota_usage ?? '?'} de ${l.config?.quota_total ?? '?'}`);
      // Lo que ya está subido en la cuenta, para no repetir ningún reel al armar la agenda.
      const ya = await pedir(fetch, `${GRAPH}/${VERSION}/${id}/media?${new URLSearchParams({ fields: 'timestamp,media_type,caption,permalink', limit: '40', access_token: token })}`).catch(() => ({ data: [] }));
      for (const m of ya.data || []) ok.push(`  ${marca} ${m.timestamp?.slice(0, 10)} ${m.permalink || ''} ${String(m.caption || '').replace(/\s+/g, ' ').slice(0, 70)}`);
    } catch (e) {
      avisos.push(limpiar(`${marca}: ${e.message}`, env));
    }
  }
  return { ok, avisos };
}

const leer = (f, si) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : si);
const guardar = (f, o) => writeFileSync(f, JSON.stringify(o, null, 2) + '\n');

// node publicar.mjs [publicar|medir|verificar]. Si hay avisos sale con error: GitHub le manda el mail a Javier.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cuentas = leer('cuentas.json', {});
  let avisos;
  if (process.argv[2] === 'verificar') {
    const r = await verificar({ cuentas });
    for (const l of r.ok) console.log(`OK ${l}`);
    avisos = r.avisos;
  } else if (process.argv[2] === 'medir') {
    const r = await medir(leer('publicado.json', []), leer('metricas.json', {}), { cuentas });
    guardar('metricas.json', r.metricas);
    avisos = r.avisos;
  } else {
    const r = await publicar(leer('agenda.json', []), leer('publicado.json', []), { cuentas, alPublicar: (p) => guardar('publicado.json', p) });
    guardar('publicado.json', r.publicados);
    console.log(`publicados en total: ${r.publicados.length}`);
    avisos = r.avisos;
  }
  for (const a of avisos) console.error(`AVISO: ${a}`);
  if (avisos.length) process.exitCode = 1;
}
