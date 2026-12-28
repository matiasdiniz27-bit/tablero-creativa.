/**
 * ESCUCHA SOCIAL ACTIVA · Creativa Política
 *
 * Robot que corre solo en Google Apps Script. Cada 3 horas busca menciones de
 * cada cliente activo, las valora con Gemini y las carga en la solapa
 * Menciones del tablero. Cada mañana escribe el resumen del día anterior y
 * cada lunes el informe de la semana.
 *
 * También arma la Agenda Mar del Plata. Cada mañana lee los medios de la
 * ciudad y el Concejo, valora cada novedad para los clientes que siguen esa
 * plaza y deja el informe diario en borrador (y el semanal los lunes).
 *
 * Instalación paso a paso en escucha/GUIA.md. Las claves van en
 * Configuración del proyecto > Propiedades de la secuencia de comandos,
 * nunca en este archivo.
 *
 *   GEMINI_KEY    obligatoria. Clave de Google AI Studio.
 *   X_BEARER      opcional. Token de la API de X (plan pago).
 *   META_TOKEN    opcional. Token de Meta con acceso a las páginas propias.
 *   APIFY_TOKEN   opcional. Token de Apify para TikTok y redes de terceros (pago por uso).
 */

const PROYECTO = 'flujo-trabajo-cretiva-politica';
const ZONA = 'America/Argentina/Buenos_Aires';
const MODELO = 'gemini-flash-latest';          // se cambia con la propiedad GEMINI_MODELO
const MODELO_RESPALDO = 'gemini-flash-lite-latest'; // más cuota gratis, se usa si el principal está saturado
const LOTE_GEMINI = 12;             // menciones por consulta a Gemini
const PAUSA_GEMINI_MS = 6500;       // pausa entre consultas para no pasar el límite gratuito por minuto
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROYECTO + '/databases/(default)/documents';
const MAX_POR_FUENTE = 30;          // menciones nuevas por fuente y por corrida
const MAX_COMENTARIOS_VIDEO = 15;
const DIAS_HACIA_ATRAS = 2;         // ventana de búsqueda de cada corrida

/* =========================================================================
   INSTALACIÓN Y PRUEBA
   ========================================================================= */

/** Crea las tareas automáticas. Se ejecuta una sola vez. */
function instalar() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('recolectar').timeBased().everyHours(3).create();
  ScriptApp.newTrigger('resumenDiario').timeBased().atHour(7).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('informeSemanal').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).inTimezone(ZONA).create();
  ScriptApp.newTrigger('agendaMdp').timeBased().atHour(6).nearMinute(40).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('agendaMdpRonda').timeBased().everyHours(3).create();
  ScriptApp.newTrigger('agendaMdpInforme').timeBased().atHour(7).nearMinute(45).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('agendaMdpSemanal').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).nearMinute(20).inTimezone(ZONA).create();
  ScriptApp.newTrigger('mapaPoder').timeBased().atHour(9).nearMinute(10).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('escenariosAlDia').timeBased().atHour(9).nearMinute(30).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('escenariosAlDia').timeBased().atHour(17).nearMinute(30).everyDays(1).inTimezone(ZONA).create();
  Logger.log('Listo. Recolección cada 3 horas, Agenda Mar del Plata a las 6.40 y cada 3 horas durante el día, resumen diario a las 7 y semanal los lunes a las 8.');
  diagnostico();
}

/** Revisa claves y accesos sin escribir menciones. */
function diagnostico() {
  geminiCaido = '';
  const p = props();
  Logger.log('Gemini: ' + (p.GEMINI_KEY ? 'clave cargada' : 'FALTA la clave GEMINI_KEY'));
  if (p.GEMINI_KEY) {
    try { gemini('Respondé solo con la palabra listo.', false); Logger.log('Gemini responde bien con el modelo ' + ultimoModelo); }
    catch (e) { Logger.log('Gemini NO responde. ' + e.message); }
  }
  Logger.log('X: ' + (p.X_BEARER ? 'token cargado' : 'sin token, se omite'));
  Logger.log('Meta (Facebook e Instagram propios): ' + (p.META_TOKEN ? 'token cargado' : 'sin token, se omite'));
  Logger.log('Apify (TikTok y redes de terceros): ' + (p.APIFY_TOKEN ? 'token cargado' : 'sin token, se omite'));
  const cs = clientesActivos();
  Logger.log('Clientes con escucha activa: ' + (cs.map(c => c.nombre + ' → "' + c.radar.nombre + '"').join(', ') || 'ninguno (falta cargar el Radar de búsqueda en Menciones)'));
}

/** Corre todo una vez, para probar. */
function probarAhora() { recolectar(); resumenDiario(); }

/* =========================================================================
   RECOLECCIÓN
   ========================================================================= */

function recolectar() {
  geminiCaido = '';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const inicio = Date.now();
    clientesActivos().forEach(c => {
      if (Date.now() - inicio > 4.5 * 60 * 1000) return; // margen ante el límite de 6 minutos
      recolectarCliente(c);
    });
  } finally { lock.releaseLock(); }
}

function recolectarCliente(c) {
  const estado = { ultima: Date.now(), fuentes: {}, nuevas: 0 };
  const vistas = urlsRecientes(c.id);
  const candidatos = [];
  const fuentes = [
    ['medios', () => buscarMedios(c.radar)],
    ['youtube', () => buscarYouTube(c.radar)],
    ['x', () => buscarX(c.radar)],
    ['meta', () => buscarMeta(c.escucha)],
    ['apify', () => buscarApify(c.radar)]
  ];
  fuentes.forEach(([k, fn]) => {
    try {
      const r = fn();
      if (r === null) { estado.fuentes[k] = { activa: false }; return; }
      const nuevos = r.filter(m => m.url && !vistas.has(m.url)).slice(0, MAX_POR_FUENTE);
      nuevos.forEach(m => vistas.add(m.url));
      candidatos.push(...nuevos);
      estado.fuentes[k] = { activa: true, ok: true, encontradas: r.length, nuevas: nuevos.length };
    } catch (e) {
      estado.fuentes[k] = { activa: true, ok: false, error: String(e && e.message || e).slice(0, 300) };
    }
  });

  // Primero las que quedaron sin valorar en corridas anteriores
  let pendientes = 0, errorGemini = '';
  try { pendientes = revalorarPendientes(c); } catch (e) { errorGemini = e.message; }

  let escribir, descartadas = 0;
  if (errorGemini) {
    escribir = candidatos.map(sinValorar);
  } else {
    try {
      const valoradas = valorar(c.radar, candidatos);
      escribir = valoradas.filter(m => m.relevante !== false);
      descartadas = valoradas.length - escribir.length;
    } catch (e) {
      // Si Gemini no responde, las menciones se guardan igual y se valoran en la próxima corrida
      errorGemini = e.message;
      escribir = candidatos.map(sinValorar);
    }
  }
  escribirMenciones(c.id, escribir);
  estado.nuevas = escribir.length;
  estado.descartadas = descartadas;
  estado.gemini = errorGemini ? { ok: false, error: errorGemini.slice(0, 300), pendientes: pendientes + escribir.length } : { ok: true, modelo: ultimoModelo };
  fsSet('clientes/' + c.id + '/config/robot', estado);
}

/* ---------- Medios: diarios, revistas y sitios de noticias (Google Noticias) ---------- */
function buscarMedios(r) {
  const q = consulta(r) + ' when:' + DIAS_HACIA_ATRAS + 'd';
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=es-419&gl=AR&ceid=AR:es-419';
  const xml = XmlService.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: false }).getContentText());
  const items = xml.getRootElement().getChild('channel').getChildren('item');
  return items.map(it => {
    const fuente = it.getChild('source');
    const titulo = it.getChildText('title') || '';
    const medio = fuente ? fuente.getText() : '';
    return {
      fecha: dia(new Date(it.getChildText('pubDate'))),
      titulo: medio && titulo.endsWith(' - ' + medio) ? titulo.slice(0, -(medio.length + 3)) : titulo,
      url: it.getChildText('link'),
      medio: medio,
      fuente: 'medio',
      texto: limpiarHtml(it.getChildText('description') || '')
    };
  });
}

/* ---------- YouTube: videos recientes y sus comentarios ---------- */
function buscarYouTube(r) {
  const desde = new Date(Date.now() - DIAS_HACIA_ATRAS * 864e5).toISOString();
  const res = YouTube.Search.list('snippet', { q: consultaSimple(r), type: 'video', order: 'date', publishedAfter: desde, maxResults: 15, regionCode: 'AR', relevanceLanguage: 'es' });
  const out = [];
  (res.items || []).forEach(v => {
    const id = v.id.videoId, sn = v.snippet, url = 'https://www.youtube.com/watch?v=' + id;
    out.push({ fecha: dia(new Date(sn.publishedAt)), titulo: sn.title, url: url, medio: sn.channelTitle, fuente: 'youtube', texto: sn.description || '' });
    try {
      const cs = YouTube.CommentThreads.list('snippet', { videoId: id, maxResults: MAX_COMENTARIOS_VIDEO, order: 'relevance', textFormat: 'plainText' });
      (cs.items || []).forEach(t => {
        const s = t.snippet.topLevelComment.snippet;
        out.push({ fecha: dia(new Date(s.publishedAt)), titulo: s.textDisplay, url: url + '&lc=' + t.id, medio: 'Comentario en «' + sn.title + '»', firma: s.authorDisplayName, fuente: 'youtube', texto: s.textDisplay, esComentario: true });
      });
    } catch (e) { /* comentarios desactivados en ese video */ }
  });
  return out;
}

/* ---------- X: búsqueda reciente (requiere plan pago de la API) ---------- */
function buscarX(r) {
  const token = props().X_BEARER;
  if (!token) return null;
  const q = consulta(r) + ' -is:retweet lang:es';
  const url = 'https://api.x.com/2/tweets/search/recent?max_results=50&query=' + encodeURIComponent(q.slice(0, 512)) +
    '&tweet.fields=created_at,public_metrics&expansions=author_id&user.fields=username,name,public_metrics';
  const res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('X respondió ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  const data = JSON.parse(res.getContentText());
  const users = {};
  ((data.includes && data.includes.users) || []).forEach(u => users[u.id] = u);
  return (data.data || []).map(t => {
    const u = users[t.author_id] || {};
    return { fecha: dia(new Date(t.created_at)), titulo: t.text, url: 'https://x.com/' + (u.username || 'i') + '/status/' + t.id, medio: u.name ? u.name + ' (@' + u.username + ')' : '', firma: u.username ? '@' + u.username : '', fuente: 'x', texto: t.text, seguidores: u.public_metrics ? u.public_metrics.followers_count : '' };
  });
}

/* ---------- Facebook e Instagram: publicaciones y comentarios de las páginas propias ---------- */
function buscarMeta(esc) {
  const token = props().META_TOKEN;
  if (!token || !esc || (!esc.fbPageId && !esc.igUserId)) return null;
  const G = 'https://graph.facebook.com/v21.0/';
  const get = (path, tk) => {
    const res = UrlFetchApp.fetch(G + path + (path.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(tk), { muteHttpExceptions: true });
    const j = JSON.parse(res.getContentText());
    if (j.error) throw new Error('Meta: ' + j.error.message);
    return j;
  };
  const desde = Math.floor((Date.now() - DIAS_HACIA_ATRAS * 864e5) / 1000);
  const out = [];
  if (esc.fbPageId) {
    const pageToken = get(esc.fbPageId + '?fields=access_token,name', token);
    const posts = get(esc.fbPageId + '/posts?since=' + desde + '&limit=25&fields=message,created_time,permalink_url,comments.limit(50){message,created_time,from,permalink_url}', pageToken.access_token || token);
    (posts.data || []).forEach(p => {
      ((p.comments && p.comments.data) || []).forEach(cm => {
        if (!cm.message) return;
        out.push({ fecha: dia(new Date(cm.created_time)), titulo: cm.message, url: cm.permalink_url || p.permalink_url + '#' + cm.id, medio: 'Comentario en Facebook · ' + (pageToken.name || 'página propia'), firma: cm.from ? cm.from.name : '', fuente: 'facebook', texto: cm.message, esComentario: true });
      });
    });
  }
  if (esc.igUserId) {
    const media = get(esc.igUserId + '/media?limit=20&fields=caption,permalink,timestamp,comments.limit(50){text,timestamp,username,id}', token);
    (media.data || []).forEach(p => {
      if (new Date(p.timestamp).getTime() / 1000 < desde - 5 * 86400) return;
      ((p.comments && p.comments.data) || []).forEach(cm => {
        out.push({ fecha: dia(new Date(cm.timestamp)), titulo: cm.text, url: p.permalink + '#c' + cm.id, medio: 'Comentario en Instagram', firma: cm.username ? '@' + cm.username : '', fuente: 'instagram', texto: cm.text, esComentario: true });
      });
    });
  }
  return out;
}

/* ---------- TikTok y redes de terceros con Apify (pago por uso) ----------
   Los "actores" de Apify se eligen al contratar. Por defecto busca en TikTok;
   se cambia con las propiedades APIFY_ACTOR_TIKTOK y APIFY_INPUT_TIKTOK. */
function buscarApify(r) {
  const token = props().APIFY_TOKEN;
  if (!token) return null;
  const actor = props().APIFY_ACTOR_TIKTOK || 'clockworks~tiktok-scraper';
  let input = { searchQueries: [consultaSimple(r)], resultsPerPage: 30, searchSection: '/video' };
  if (props().APIFY_INPUT_TIKTOK) input = JSON.parse(props().APIFY_INPUT_TIKTOK.replace('{{consulta}}', consultaSimple(r)));
  const res = UrlFetchApp.fetch('https://api.apify.com/v2/acts/' + actor + '/run-sync-get-dataset-items?timeout=120&token=' + encodeURIComponent(token), {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(input), muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) throw new Error('Apify respondió ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  const limite = Date.now() - (DIAS_HACIA_ATRAS + 1) * 864e5;
  return JSON.parse(res.getContentText()).map(it => {
    const f = it.createTimeISO || it.createTime && new Date(it.createTime * 1000).toISOString() || it.timestamp || it.date;
    const a = it.authorMeta || it.author || {};
    return { fecha: f ? dia(new Date(f)) : dia(new Date()), ts: f ? new Date(f).getTime() : Date.now(), titulo: it.text || it.title || it.caption || '', url: it.webVideoUrl || it.url || it.postUrl || '', medio: a.nickName || a.name || '', firma: a.name ? '@' + a.name : '', fuente: 'tiktok', texto: it.text || it.caption || '', seguidores: a.fans || a.followers || '' };
  }).filter(m => m.url && m.ts >= limite);
}

/* =========================================================================
   VALORACIÓN CON GEMINI
   ========================================================================= */

function sinValorar(m) { return Object.assign({}, m, { tono: 'neutro', puntaje: null, tema: '', accion: 'ninguna', resumen: '', valorada: false }); }

/** Valora las menciones que quedaron pendientes porque Gemini no respondió. Devuelve cuántas siguen pendientes. */
function revalorarPendientes(c) {
  const pend = fsQuery('clientes/' + c.id, 'menciones', { fieldFilter: { field: { fieldPath: 'valorada' }, op: 'EQUAL', value: { booleanValue: false } } }).slice(0, 36);
  if (!pend.length) return 0;
  const val = valorar(c.radar, pend.map(m => ({ titulo: m.titulo, texto: m.titulo, medio: m.medio, firma: m.firma, fuente: m.fuente, _id: m._id, accion: m.accion, nota: m.nota })));
  val.forEach((v, k) => {
    const orig = pend[k], ruta = 'clientes/' + c.id + '/menciones/' + orig._id;
    const tocada = (orig.nota || '') !== '' || (orig.accion || 'ninguna') !== 'ninguna';
    if (v.relevante === false && !tocada) { fetchFs('DELETE', FS + '/' + ruta); return; }
    const campos = { tono: v.tono, puntaje: v.puntaje, tema: v.tema, resumen: v.resumen, valorada: true };
    if (!tocada) campos.accion = v.accion; // no cambia una acción que eligió el equipo
    fsUpdate(ruta, campos);
  });
  return 0;
}

function valorar(r, items) {
  if (!items.length) return [];
  const out = [];
  for (let i = 0; i < items.length; i += LOTE_GEMINI) {
    if (i) Utilities.sleep(PAUSA_GEMINI_MS);
    const lote = items.slice(i, i + LOTE_GEMINI);
    const lista = lote.map((m, k) => ({ i: k, fuente: m.fuente, medio: m.medio, autor: m.firma || '', texto: (m.titulo + '\n' + (m.texto || '')).slice(0, 900) }));
    const prompt =
      'Sos analista de escucha social de una consultora política argentina. El cliente es "' + r.nombre + '"' +
      (r.contexto ? ' (contexto: ' + r.contexto + ')' : '') + '.\n' +
      'Para cada mención de la lista devolvé un objeto con estos campos.\n' +
      '- i, el mismo número recibido\n' +
      '- relevante, false si habla de otra persona con el mismo nombre o no tiene relación con el cliente\n' +
      '- tono, "positivo", "neutro" o "negativo" respecto del cliente\n' +
      '- puntaje, entero de -2 (muy negativo) a 2 (muy positivo)\n' +
      '- tema, dos a cuatro palabras\n' +
      '- accion, "ninguna", "monitorear", "responder" o "escalar" (escalar si hay riesgo de crisis, denuncia o ataque coordinado)\n' +
      '- resumen, una frase de hasta 200 caracteres sobre qué dice y por qué importa\n' +
      'Respondé solo con un arreglo JSON.\n\n' + JSON.stringify(lista);
    const res = gemini(prompt, true);
    const porI = {};
    (Array.isArray(res) ? res : []).forEach(x => { if (x && typeof x.i === 'number') porI[x.i] = x; });
    lote.forEach((m, k) => {
      const v = porI[k] || {};
      out.push(Object.assign({}, m, {
        relevante: v.relevante !== false,
        tono: ['positivo', 'neutro', 'negativo'].includes(v.tono) ? v.tono : 'neutro',
        puntaje: Math.max(-2, Math.min(2, parseInt(v.puntaje, 10) || 0)),
        tema: String(v.tema || '').slice(0, 60),
        accion: ['ninguna', 'monitorear', 'responder', 'escalar'].includes(v.accion) ? v.accion : 'ninguna',
        resumen: String(v.resumen || '').slice(0, 400),
        valorada: true
      }));
    });
  }
  return out;
}

let ultimoModelo = '', geminiCaido = '';
function gemini(prompt, json) {
  // Si ya falló en esta ejecución no insiste, para no pasar el límite de 6 minutos de Apps Script
  if (geminiCaido) throw new Error(geminiCaido);
  try { return geminiLlamar(prompt, json); }
  catch (e) { geminiCaido = e.message; throw e; }
}
function geminiLlamar(prompt, json) {
  const p = props(), key = p.GEMINI_KEY;
  if (!key) throw new Error('Falta la clave GEMINI_KEY en las propiedades del proyecto.');
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } };
  if (json) body.generationConfig.responseMimeType = 'application/json';
  const modelos = [p.GEMINI_MODELO || MODELO, MODELO_RESPALDO].filter((m, i, a) => a.indexOf(m) === i);
  let ultimo = '';
  for (const modelo of modelos) {
    for (let intento = 0; intento < 2; intento++) {
      const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modelo + ':generateContent', {
        method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': key }, payload: JSON.stringify(body), muteHttpExceptions: true
      });
      const code = res.getResponseCode(), txt = res.getContentText();
      if (code === 200) {
        ultimoModelo = modelo;
        const d = JSON.parse(txt);
        const out = (((d.candidates || [])[0] || {}).content || { parts: [] }).parts.map(x => x.text || '').join('');
        if (!json) return out;
        try { return JSON.parse(out); } catch (e) { const m = out.match(/[\[{][\s\S]*[\]}]/); return m ? JSON.parse(m[0]) : null; }
      }
      let msg = '', espera = 0;
      try {
        const e = JSON.parse(txt).error || {};
        msg = e.message || '';
        (e.details || []).forEach(d => { if (d.retryDelay) espera = parseFloat(d.retryDelay) || 0; });
      } catch (e) { msg = txt.slice(0, 200); }
      ultimo = modelo + ' respondió ' + code + (msg ? '. ' + msg.slice(0, 220) : '');
      if (code === 400 && /api key/i.test(msg)) throw new Error('La clave de Gemini no es válida. Revisá GEMINI_KEY. ' + msg.slice(0, 160));
      if (code === 403) throw new Error('La clave de Gemini no tiene permiso. Revisá que la API esté habilitada en Google AI Studio. ' + msg.slice(0, 160));
      if (code === 404) break;                                   // modelo inexistente, probar el de respaldo
      if (code === 429 && /per ?day|PerDay|daily/i.test(msg)) break; // cuota del día agotada en este modelo
      if (code === 429 || code >= 500) { Utilities.sleep(Math.min(30, Math.max(espera, 10)) * 1000); continue; }
      throw new Error('Gemini ' + ultimo);
    }
  }
  throw new Error('Gemini no respondió. Último intento, ' + ultimo + '. Si dice cuota (quota), el plan gratuito llegó a su límite y se libera solo en unas horas.');
}

/* =========================================================================
   RESUMEN DIARIO E INFORME SEMANAL
   ========================================================================= */

function resumenDiario() {
  geminiCaido = '';
  const ayer = dia(new Date(Date.now() - 864e5));
  clientesActivos().forEach(c => {
    try { escribirInforme(c, 'diario', ayer, ayer); } catch (e) { Logger.log(c.nombre + ': ' + e); }
  });
}

function informeSemanal() {
  geminiCaido = '';
  const hasta = dia(new Date(Date.now() - 864e5)), desde = dia(new Date(Date.now() - 7 * 864e5));
  clientesActivos().forEach(c => {
    try { escribirInforme(c, 'semanal', desde, hasta); } catch (e) { Logger.log(c.nombre + ': ' + e); }
  });
}

function escribirInforme(c, tipo, desde, hasta) {
  const ms = mencionesEntre(c.id, desde, hasta);
  const cuenta = lista => ({ total: lista.length, positivo: lista.filter(m => m.tono === 'positivo').length, neutro: lista.filter(m => (m.tono || 'neutro') === 'neutro').length, negativo: lista.filter(m => m.tono === 'negativo').length });
  const porFuente = {};
  ms.forEach(m => { porFuente[m.fuente || 'medio'] = (porFuente[m.fuente || 'medio'] || 0) + 1; });
  const conPuntaje = ms.filter(m => typeof m.puntaje === 'number');
  const indice = conPuntaje.length ? Math.round(conPuntaje.reduce((a, m) => a + m.puntaje, 0) / conPuntaje.length * 50) : null; // de -100 a 100

  let anterior = null;
  if (tipo === 'semanal') {
    const d0 = dia(new Date(new Date(desde + 'T12:00:00').getTime() - 7 * 864e5)), d1 = dia(new Date(new Date(desde + 'T12:00:00').getTime() - 864e5));
    anterior = cuenta(mencionesEntre(c.id, d0, d1));
  }

  let analisis = { titular: 'Sin menciones en el período', resumen: 'No se registraron menciones de ' + c.radar.nombre + ' entre el ' + desde + ' y el ' + hasta + '.', temas: [], alertas: [], recomendaciones: [] };
  if (ms.length) {
    const muestra = ms.sort((a, b) => Math.abs(b.puntaje || 0) - Math.abs(a.puntaje || 0)).slice(0, 250)
      .map(m => ({ fecha: m.fecha, fuente: m.fuente, medio: m.medio, tono: m.tono, puntaje: m.puntaje, tema: m.tema, texto: (m.resumen || m.titulo || '').slice(0, 300), accion: m.accion }));
    const prompt =
      'Sos jefe de monitoreo de una consultora política argentina. Escribí el ' + (tipo === 'diario' ? 'resumen diario del ' + desde : 'informe semanal del ' + desde + ' al ' + hasta) +
      ' sobre "' + c.radar.nombre + '". Tono profesional, frases cortas, sin relleno. Distinguí datos de interpretaciones y no confundas conversación digital con intención de voto.\n' +
      'Cifras ya calculadas ' + JSON.stringify(cuenta(ms)) + '. Por fuente ' + JSON.stringify(porFuente) + (anterior ? '. Semana anterior ' + JSON.stringify(anterior) : '') + '.\n' +
      'Devolvé solo un objeto JSON con titular (una frase), resumen (' + (tipo === 'diario' ? 'un párrafo' : 'dos o tres párrafos, con la comparación contra la semana anterior') + '), ' +
      'temas (arreglo de hasta 6 objetos con tema, menciones y tono), alertas (arreglo de textos, vacío si no hay) y recomendaciones (arreglo de hasta 4 textos).\n\nMenciones\n' + JSON.stringify(muestra);
    let r;
    try { r = gemini(prompt, true) || {}; }
    catch (e) {
      r = { titular: 'Resumen sin redactar', resumen: 'Gemini no respondió al armar este informe (' + e.message.slice(0, 160) + '). Las cifras y las menciones destacadas están completas.', temas: [], alertas: [], recomendaciones: [] };
    }
    analisis = {
      titular: String(r.titular || '').slice(0, 200),
      resumen: String(r.resumen || '').slice(0, 4000),
      temas: (Array.isArray(r.temas) ? r.temas : []).slice(0, 6).map(t => ({ tema: String(t.tema || '').slice(0, 60), menciones: parseInt(t.menciones, 10) || 0, tono: String(t.tono || '').slice(0, 20) })),
      alertas: (Array.isArray(r.alertas) ? r.alertas : []).slice(0, 6).map(x => String(x).slice(0, 400)),
      recomendaciones: (Array.isArray(r.recomendaciones) ? r.recomendaciones : []).slice(0, 4).map(x => String(x).slice(0, 400))
    };
  }
  const destacadas = ms.filter(m => m.accion === 'escalar' || m.accion === 'responder' || Math.abs(m.puntaje || 0) === 2).slice(0, 12)
    .map(m => ({ titulo: (m.titulo || '').slice(0, 200), url: m.url || '', medio: m.medio || '', tono: m.tono || 'neutro', fecha: m.fecha }));
  fsSet('clientes/' + c.id + '/informes/' + tipo + '-' + hasta, Object.assign({
    tipo: tipo, desde: desde, hasta: hasta, fecha: hasta, creado: Date.now(),
    cifras: cuenta(ms), porFuente: porFuente, indice: indice, anterior: anterior, destacadas: destacadas
  }, analisis));
}

/* =========================================================================
   FIRESTORE
   ========================================================================= */

function clientesActivos() {
  const out = [];
  fsList('clientes').forEach(c => {
    if (c.data.estado === 'archivado') return;
    const radar = fsGet('clientes/' + c.id + '/config/radar') || {};
    const escucha = fsGet('clientes/' + c.id + '/config/escucha') || {};
    const nombre = (radar.nombre || c.data.nombre || '').trim();
    if (!nombre || escucha.activo === false) return;
    out.push({ id: c.id, nombre: c.data.nombre || nombre, radar: { nombre: nombre, contexto: radar.contexto || '', excluir: radar.excluir || '' }, escucha: escucha });
  });
  return out;
}

function urlsRecientes(cid) {
  const desde = dia(new Date(Date.now() - 20 * 864e5));
  return new Set(fsQuery('clientes/' + cid, 'menciones', { fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: desde } } }, ['url'])
    .map(m => (m.url || '').trim()).filter(Boolean));
}

function mencionesEntre(cid, desde, hasta) {
  return fsQuery('clientes/' + cid, 'menciones', { compositeFilter: { op: 'AND', filters: [
    { fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: desde } } },
    { fieldFilter: { field: { fieldPath: 'fecha' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: hasta } } }
  ] } });
}

function escribirMenciones(cid, lista) {
  if (!lista.length) return;
  const ahora = Date.now();
  const writes = lista.map(m => {
    const id = 'r' + Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, m.url).map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('').slice(0, 20);
    const seg = parseInt(m.seguidores, 10) || '';
    const doc = {
      fecha: m.fecha, url: String(m.url).slice(0, 600), titulo: String(m.titulo || m.url).replace(/\s+/g, ' ').slice(0, 300),
      resumen: m.resumen || '', medio: String(m.medio || '').slice(0, 120), firma: String(m.firma || '').slice(0, 120),
      fuente: m.fuente, tono: m.tono, puntaje: m.puntaje, tema: m.tema, etiquetas: m.esComentario ? 'comentario' : '',
      seguidores: seg, alcance: seg ? (seg >= 100000 ? 'alto' : seg >= 10000 ? 'medio' : 'bajo') : '',
      accion: m.accion, nota: '', origen: 'robot', autor: 'robot', at: ahora, valorada: m.valorada !== false
    };
    if (m.puntaje === null || m.puntaje === undefined) delete doc.puntaje;
    // exists:false no pisa una mención que el equipo ya editó
    return { update: { name: FS.replace('https://firestore.googleapis.com/v1/', '') + '/clientes/' + cid + '/menciones/' + id, fields: toFs(doc).mapValue.fields }, currentDocument: { exists: false } };
  });
  for (let i = 0; i < writes.length; i += 100) {
    fetchFs('POST', FS.replace('/documents', '/documents:batchWrite'), { writes: writes.slice(i, i + 100) });
  }
}

function fsGet(path) {
  const r = fetchFs('GET', FS + '/' + path, null, true);
  return r ? fromFs({ mapValue: { fields: r.fields || {} } }) : null;
}
function fsUpdate(path, campos) {
  const mask = Object.keys(campos).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  fetchFs('PATCH', FS + '/' + path + '?' + mask + '&currentDocument.exists=true', { fields: toFs(campos).mapValue.fields });
}
function fsSet(path, data) { fetchFs('PATCH', FS + '/' + path, { fields: toFs(data).mapValue.fields }); }
function fsList(col) {
  const out = []; let tok = '';
  do {
    const r = fetchFs('GET', FS + '/' + col + '?pageSize=300' + (tok ? '&pageToken=' + tok : '')) || {};
    (r.documents || []).forEach(d => out.push({ id: d.name.split('/').pop(), data: fromFs({ mapValue: { fields: d.fields || {} } }) }));
    tok = r.nextPageToken || '';
  } while (tok);
  return out;
}
function fsQuery(parent, col, where, campos) {
  const q = { structuredQuery: { from: [{ collectionId: col }], where: where, limit: 2000 } };
  if (campos) q.structuredQuery.select = { fields: campos.map(f => ({ fieldPath: f })) };
  const r = fetchFs('POST', FS + '/' + parent + ':runQuery', q) || [];
  return r.filter(x => x.document).map(x => Object.assign(fromFs({ mapValue: { fields: x.document.fields || {} } }), { _id: x.document.name.split('/').pop() }));
}
function fetchFs(method, url, body, permitir404) {
  const opt = { method: method, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch(url, opt), code = res.getResponseCode();
  if (code === 404 && permitir404) return null;
  if (code >= 300) throw new Error('Firestore ' + code + ': ' + res.getContentText().slice(0, 300));
  return JSON.parse(res.getContentText() || '{}');
}

function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  const fields = {};
  Object.keys(v).forEach(k => { if (v[k] !== undefined) fields[k] = toFs(v[k]); });
  return { mapValue: { fields: fields } };
}
function fromFs(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs);
  if ('mapValue' in v) { const o = {}; Object.keys(v.mapValue.fields || {}).forEach(k => o[k] = fromFs(v.mapValue.fields[k])); return o; }
  return null;
}

/* =========================================================================
   SIMULADOR DE ESCENARIOS
   Pone al día la situación electoral de hoy (con búsqueda en Google) y vuelve
   a analizar los escenarios guardados en el tablero. Corre solo dos veces por
   día y también se puede ejecutar a mano. El tablero tiene el botón
   "Poner todo al día ahora" que hace lo mismo desde el navegador.
   ========================================================================= */
const SCN_MAX_POR_CORRIDA = 5;   // escenarios por corrida. Los análisis son largos y Apps Script corta a los 6 minutos
const SCN_NIVELES = ['Nación', 'Provincia de Buenos Aires', 'Quinta sección electoral', 'General Pueyrredon'];
/** Forma del análisis. Es el mismo texto que usa el tablero. */
const SCN_FORMA = "{\"titulo\":\"nombre corto del escenario\",\"resumen\":\"qué pasa en este escenario, de 4 a 6 frases\",\"probabilidad\":\"baja|media|alta\",\"porQue\":\"por qué esa probabilidad, en 2 frases\",\"claves\":[\"conclusión que el cliente tiene que llevarse, una frase\"],\"niveles\":[{\"nivel\":\"uno de Nación, Provincia de Buenos Aires, Quinta sección electoral, General Pueyrredon\",\"lectura\":\"qué cambia en este nivel, de 3 a 4 frases\",\"mirar\":\"lo que define este nivel, una frase\",\"ganan\":[{\"quien\":\"espacio o dirigente\",\"por\":\"frase corta\"}],\"pierden\":[{\"quien\":\"\",\"por\":\"\"}]}],\"clientes\":[{\"id\":\"id del cliente\",\"efecto\":\"conviene|neutro|perjudica\",\"por\":\"por qué, de 2 a 3 frases\",\"estrategia\":\"la jugada que le conviene, de 3 a 4 frases\",\"mensaje\":\"eje de comunicación sugerido, una frase\",\"acercarse\":[\"con quién conviene acercarse y para qué\"],\"evitar\":[\"lo que no conviene hacer\"],\"decisiones\":[\"decisión concreta que conviene anticipar, con verbo\"],\"cuando\":\"hasta cuándo hay tiempo para decidir\"}],\"calendario\":[{\"fecha\":\"AAAA-MM-DD o AAAA-MM\",\"hito\":\"qué pasa o qué se define\",\"tipo\":\"dato|proyeccion\"}],\"variantes\":[{\"si\":\"condición extra que empieza con Si\",\"entonces\":\"cómo cambia el escenario y para quién, 1 o 2 frases\"}],\"senales\":[\"hecho observable que avisaría que este escenario se está dando\"],\"riesgos\":[\"riesgo o cosa que puede salir mal\"],\"datos\":[{\"texto\":\"afirmación en la que se apoya el análisis\",\"tipo\":\"dato|proyeccion\",\"fuente\":\"medio si es dato, vacío si es proyección\",\"fecha\":\"AAAA-MM-DD de publicación si es dato\"}]}\nIncluí los cuatro niveles en ese orden, de 2 a 5 ganan y pierden por nivel, todos los clientes, de 3 a 5 decisiones por cliente, de 1 a 3 en acercarse y en evitar, de 3 a 5 claves, de 4 a 8 hitos de calendario ordenados por fecha, de 2 a 4 variantes, de 4 a 6 señales, de 3 a 5 riesgos y de 6 a 10 datos.\nCada frase tiene que aportar algo concreto, un nombre, un plazo, un dato con fuente o una consecuencia. Separá siempre el dato con fuente de la proyección. Pensá como estratega que tiene que aconsejar al cliente qué hacer y cuándo.";
const SCN_PROP_FIN = "Devolvé solo un JSON válido con esta forma {\"propuestos\":[{\"titulo\":\"nombre corto\",\"porQue\":\"qué novedad lo hace posible y por qué importa, 2 frases\",\"probabilidad\":\"baja|media|alta\",\"elecciones\":{\"id de la palanca\":\"id de la opción\"},\"otro\":\"supuesto que las palancas no cubren, o vacío\"}]}\nProponé de 6 a 8 escenarios distintos entre sí. Cada uno mueve entre 2 y 5 palancas. Incluí al menos uno de baja probabilidad y mucho impacto y al menos uno que use otro para algo que las palancas no cubren. Usá solo ids de la lista.";
const SCN_REGLAS = 'Reglas de escritura obligatorias. Español rioplatense, tono humano y directo, frases cortas. Prohibido usar dos puntos en los textos. Nada de muletillas ni relleno. Evitá estructuras del tipo no es X sino Y. No inventes cifras, fechas, encuestas, cargos ni citas. Si algo no está en los datos o en una fuente que encontraste, marcalo como proyección.';

/** Instala solo la tarea de escenarios, sin tocar las demás. Corre a las 9.30 y a las 17.30. */
function instalarEscenarios() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'escenariosAlDia').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('escenariosAlDia').timeBased().atHour(9).nearMinute(30).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('escenariosAlDia').timeBased().atHour(17).nearMinute(30).everyDays(1).inTimezone(ZONA).create();
  Logger.log('Listo. Los escenarios se ponen al día solos todos los días cerca de las 9.30 y de las 17.30.');
}
/** Para correrlo a mano cuando quieras. */
function probarEscenarios() { escenariosAlDia(); }

function escenariosAlDia() {
  geminiCaido = '';
  const t0 = Date.now(), cfg = fsGet('config/escenarios') || {}, hoyS = dia(new Date()), corte = scnCorte();
  const estado = { at: Date.now(), base: false, analizados: 0, pendientes: 0, viejos: 0, error: '' };
  // 1. Situación de hoy. La vigencia la controla el código, no Gemini
  const baseTodo = Array.isArray(cfg.base) && cfg.base.length ? cfg.base : [];
  let base = baseTodo.filter(b => scnVigente(b, hoyS, corte)), historia = scnHistUnir(baseTodo.filter(b => !scnVigente(b, hoyS, corte)), cfg.historia || []);
  const notas = scnNotas();
  try {
    const r = scnBuscar(scnPromptBase(base, hoyS, corte, notas.slice(0, 40)));
    const P = scnPartir(r.j, hoyS, corte);
    estado.viejos = P.hist.length;
    if (P.base.length) {
      historia = scnHistUnir(P.hist, historia);
      const campos = { base: P.base, historia: historia, baseAt: Date.now(), basePor: 'robot', baseFuentes: r.fuentes };
      if (baseTodo.length) campos.baseAnterior = baseTodo;
      if (cfg && Object.keys(cfg).length) fsUpdate('config/escenarios', campos); else fsSet('config/escenarios', campos);
      base = P.base; estado.base = true;
      Logger.log('Situación de hoy actualizada · ' + P.base.length + ' hechos de los últimos ' + SCN_DIAS + ' días · ' + P.base.filter(b => b.nuevo).length + ' nuevos · ' + P.hist.length + ' viejos pasaron a antecedentes');
    } else Logger.log('Gemini trajo solo hechos viejos. La situación de hoy quedó como estaba.');
  } catch (e) { estado.error = 'Situación de hoy · ' + e.message.slice(0, 160); Logger.log(estado.error); }
  // 2. Escenarios posibles según las novedades, para que el tablero los ofrezca
  const ctx = scnContexto(base, historia, hoyS, corte, notas), pals = scnPalancas(cfg);
  estado.propuestos = 0;
  if (!geminiCaido) {
    try {
      const r = scnBuscar(scnPromptProp(ctx, pals)), L = scnLimpiarProp(r.j, pals);
      if (L.length) { fsUpdate('config/escenarios', { propuestos: { lista: L, at: Date.now(), por: 'robot' } }); estado.propuestos = L.length; Logger.log('Escenarios posibles · Gemini propuso ' + L.length); }
    } catch (e) { estado.error = (estado.error ? estado.error + ' · ' : '') + 'Escenarios posibles · ' + e.message.slice(0, 120); Logger.log(estado.error); }
    Utilities.sleep(PAUSA_GEMINI_MS);
  }
  // 3. Escenarios guardados, primero los que hace más que no se actualizan
  const lista = fsList('escenarios').filter(d => d.data && d.data.analisis).sort((a, b) => (a.data.actualizado || a.data.at || 0) - (b.data.actualizado || b.data.at || 0));
  if (lista.length && !geminiCaido) {
    for (let i = 0; i < lista.length && i < SCN_MAX_POR_CORRIDA; i++) {
      if (Date.now() - t0 > 3.8 * 60e3) break;   // cada análisis largo tarda hasta un minuto y medio
      const e = lista[i].data;
      try {
        const r = scnBuscar(scnPrompt(ctx, pals, e.elecciones || {}, e.otro || ''));
        if (!r.j || !Array.isArray(r.j.niveles)) throw new Error('análisis incompleto');
        fsUpdate('escenarios/' + lista[i].id, { analisis: scnFechar(r.j, corte), fuentes: r.fuentes, modelo: r.modelo, busqueda: r.busqueda, anterior: scnResumen(e.analisis, e.actualizado || e.at), actualizado: Date.now(), actualizadoPor: 'robot' });
        estado.analizados++;
      } catch (err) { estado.error = (estado.error ? estado.error + ' · ' : '') + 'Escenario ' + lista[i].id + ' · ' + err.message.slice(0, 120); if (geminiCaido) break; }
      Utilities.sleep(PAUSA_GEMINI_MS);
    }
    estado.pendientes = Math.max(0, lista.length - estado.analizados);
  }
  try { fsUpdate('config/escenarios', { robot: estado }); } catch (e) { try { fsSet('config/escenarios', { robot: estado }); } catch (e2) { } }
  Logger.log('Escenarios · situación ' + (estado.base ? 'actualizada' : 'sin cambios') + ' · ' + estado.propuestos + ' escenarios posibles · ' + estado.analizados + ' escenarios analizados de ' + lista.length + (estado.error ? ' · ' + estado.error : ''));
  if (estado.pendientes) Logger.log('Quedaron ' + estado.pendientes + ' escenarios para la próxima corrida. Si los querés ya, ejecutá probarEscenarios otra vez.');
}

/** Un hecho es de hoy si tiene fecha real dentro de los últimos SCN_DIAS días. */
const SCN_DIAS = 120;
function scnCorte() { return dia(new Date(Date.now() - SCN_DIAS * 864e5)); }
/** También mira el año que trae el link de la nota, por si Gemini le pone una fecha nueva a una nota vieja. */
function scnAnioUrl(u) { const m = String(u || '').match(/[\/_-](20[0-3]\d)[\/_-]/); return m ? m[1] : ''; }
function scnVigente(b, hoyS, corte) { const a = b && scnAnioUrl(b.url); return !!b && /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || '') && b.fecha <= hoyS && b.fecha >= corte && !(a && a < corte.slice(0, 4)); }
function scnPartir(j, hoyS, corte) {
  const todo = scnLimpiarBase([].concat((j && j.base) || [], ((j && j.historia) || []).map(h => Object.assign({}, h, { estado: 'discusion' }))));
  return { base: todo.filter(b => scnVigente(b, hoyS, corte)).slice(0, 14), hist: todo.filter(b => !scnVigente(b, hoyS, corte)).slice(0, 10) };
}
function scnHistUnir(a, b) {
  const vistos = {};
  return [].concat(a || [], b || []).filter(x => x && x.t && !vistos[x.t] && (vistos[x.t] = 1)).slice(0, 20).map(x => { const o = Object.assign({}, x); delete o.nuevo; return o; });
}
/** Los datos del análisis con fecha anterior al corte quedan como antecedente. */
function scnFechar(j, corte) {
  if (j && Array.isArray(j.datos)) j.datos.forEach(d => { if (d && d.tipo === 'dato' && /^\d{4}-\d{2}-\d{2}$/.test(d.fecha || '') && d.fecha < corte) d.tipo = 'antecedente'; });
  return j;
}
/** Lo mínimo para mostrar qué cambió entre un análisis y el siguiente. */
function scnResumen(a, at) {
  a = a || {};
  const ef = {}; (a.clientes || []).forEach(c => { if (c && c.id) ef[c.id] = c.efecto || 'neutro'; });
  return { probabilidad: a.probabilidad || '', efectos: ef, titulo: a.titulo || '', at: at || 0 };
}
function scnLimpiarBase(l) {
  return (Array.isArray(l) ? l : []).filter(b => b && b.t).slice(0, 30).map(b => ({ t: String(b.t).slice(0, 400), estado: b.estado === 'confirmado' ? 'confirmado' : 'discusion', fecha: String(b.fecha || '').slice(0, 10),
    fuente: String(b.fuente || '').slice(0, 80), url: /^https?:\/\//.test(b.url || '') ? String(b.url).slice(0, 600) : '', nuevo: !!b.nuevo }));
}
function scnPalancas(cfg) {
  const fijas = [
    ['nacion', 'Nación', 'Imagen del gobierno de Milei en 2027', [['sube', 'Llega en alza'], ['baja', 'Llega en caída']]],
    ['economia', 'Nación', 'Economía al llegar a la elección', [['estable', 'Inflación baja y salarios que repuntan'], ['rebrota', 'Inflación en alza o recesión']]],
    ['presiPj', 'Nación', 'Candidatura presidencial del peronismo', [['kicillof', 'Kicillof es el candidato'], ['otro', 'Va otro dirigente'], ['interna', 'Se define en una interna']]],
    ['terceraVia', 'Nación', 'Frente de gobernadores y tercera vía', [['fuerte', 'Compite con candidato propio y crece'], ['debil', 'Se diluye o se suma a otro frente']]],
    ['pasoPba', 'Provincia de Buenos Aires', 'PASO bonaerenses', [['si', 'Se hacen el 8 de agosto'], ['no', 'Se suspenden']]],
    ['desdoble', 'Provincia de Buenos Aires', 'Calendario bonaerense', [['unif', 'Unificado con Nación el 24 de octubre'], ['desd', 'Desdoblado y adelantado']]],
    ['llaPro', 'Provincia de Buenos Aires', 'Alianza La Libertad Avanza y PRO', [['unida', 'Van juntos'], ['rota', 'Van separados']]],
    ['santilli', 'Provincia de Buenos Aires', 'Candidatura de la alianza a gobernador', [['santilli', 'Santilli se confirma'], ['cambia', 'La alianza cambia de candidato']]],
    ['ucr', 'Provincia de Buenos Aires', 'Radicalismo', [['dentro', 'Entra a la alianza'], ['fuera', 'Va por afuera o se divide']]],
    ['peronismo', 'Provincia de Buenos Aires', 'Peronismo bonaerense', [['unido', 'Unido en un frente'], ['partido', 'Partido entre Kicillof y el kirchnerismo']]],
    ['gobPj', 'Provincia de Buenos Aires', 'Candidatura peronista a gobernador', [['kicillof', 'La elige Kicillof'], ['cfk', 'La impone el kirchnerismo'], ['interna', 'Se define en PASO']]],
    ['reeleccion', 'Provincia de Buenos Aires', 'Reelección indefinida de intendentes', [['deroga', 'Se habilita'], ['sigue', 'Sigue el límite']]],
    ['lista5', 'Quinta sección electoral', 'Cabeza de la lista seccional de la alianza', [['mdp', 'Un dirigente de Mar del Plata'], ['otro', 'Alguien de otro distrito de la sección']]],
    ['lista5pj', 'Quinta sección electoral', 'Cabeza de la lista seccional del peronismo', [['mdp', 'Un dirigente de Mar del Plata'], ['otro', 'Alguien de otro distrito de la sección']]],
    ['intend5', 'Quinta sección electoral', 'Intendentes de la sección en la campaña', [['juegan', 'Se ponen al frente'], ['cuidan', 'Cuidan su distrito y no se mojan']]],
    ['candMdp', 'General Pueyrredon', 'Candidatura a intendente de la alianza en Mar del Plata', [['paso', 'Se define en PASO'], ['dedo', 'Se define por acuerdo de cúpula']]],
    ['montenegro', 'General Pueyrredon', 'Montenegro en el armado local', [['bendice', 'Bendice a un candidato'], ['prescinde', 'Queda al margen o enfrentado']]],
    ['pjMdp', 'General Pueyrredon', 'Candidatura peronista a intendente', [['unidad', 'Lista de unidad'], ['interna', 'Interna en PASO'], ['dividido', 'Van divididos']]],
    ['gestion', 'General Pueyrredon', 'Gestión municipal al llegar a 2027', [['bien', 'Llega bien valorada'], ['mal', 'Llega mal valorada']]],
    ['vecinal', 'General Pueyrredon', 'Opción vecinal o tercera lista local', [['fuerte', 'Aparece una opción fuerte'], ['no', 'No aparece']]],
    ['concejo', 'General Pueyrredon', 'Concejo Deliberante después de 2027', [['retiene', 'El oficialismo retiene la mayoría'], ['pierde', 'El oficialismo la pierde']]]
  ].map(x => ({ id: x[0], nivel: x[1], q: x[2], op: x[3] }));
  return fijas.concat((cfg && cfg.palancas) || []);
}
function scnNotas() {
  const d30 = dia(new Date(Date.now() - 30 * 864e5)), imp = { alto: 0, medio: 1, bajo: 2 };
  return mdpConsulta({ fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: d30 } } }, ['fecha', 'medio', 'titulo', 'resumen', 'ambito', 'impacto', 'descartada'])
    .filter(a => !a.descartada && ['partidos', 'provincia', 'nacion', 'concejo', 'ejecutivo'].indexOf(a.ambito) >= 0)
    .sort((a, b) => (imp[a.impacto] ?? 1) - (imp[b.impacto] ?? 1) || String(b.fecha).localeCompare(String(a.fecha))).slice(0, 70)
    .map(a => ({ fecha: a.fecha, medio: a.medio || '', titulo: a.titulo, resumen: String(a.resumen || '').slice(0, 320), ambito: a.ambito, impacto: a.impacto || '' }));
}
function scnContexto(base, historia, hoyS, corte, notas) {
  let actores = [];
  try { actores = fsList('actores').map(d => d.data).filter(a => a.estado === 'aprobado' && (a.influencia === 'alta' || (a.menciones || 0) >= 3)).sort((a, b) => (b.menciones || 0) - (a.menciones || 0)).slice(0, 40).map(a => ({ nombre: a.nombre, cargo: a.cargo || '', organizacion: a.organizacion || '', influencia: a.influencia || '' })); } catch (e) { }
  const clientes = fsList('clientes').filter(c => c.data.estado !== 'archivado').map(c => ({ id: c.id, nombre: c.data.nombre || '', cargo: c.data.cargo || '', espacio: c.data.espacio || '', funcionario: c.data.funcionario || '', aliados: c.data.aliados || '', eleccion: c.data.eleccion || '', pregunta: c.data.pregunta || '' }));
  return { hoy: hoyS, corte: corte, base: base, historia: (historia || []).map(b => ({ t: b.t, fecha: b.fecha || '', fuente: b.fuente || '' })), notas: notas, actores: actores, clientes: clientes };
}
function scnFechaTxt(hoyS, corte) {
  return 'Hoy es ' + hoyS + '. Estamos a fines de 2026 y las próximas elecciones son en 2027. Las elecciones de 2023 y de 2025 ya pasaron y son historia.\n' +
    'Al buscar en Google sumá el mes y el año actual a cada búsqueda y usá solo notas publicadas entre ' + corte + ' y ' + hoyS + '. No tomes como novedad nada anterior a ' + corte + ', aunque Google lo muestre primero.\n';
}
function scnPrompt(C, pals, el, otro) {
  const sup = pals.filter(p => el[p.id]).map(p => { const o = (p.op || []).filter(x => x[0] === el[p.id])[0]; return p.q + ', ' + (o ? o[1] : el[p.id]); });
  return 'Sos el analista político senior de Creativa Política, consultora de comunicación política de Mar del Plata (partido de General Pueyrredon, quinta sección electoral de la provincia de Buenos Aires). ' + scnFechaTxt(C.hoy, C.corte) +
    'Tenés que simular un escenario electoral para 2027 y decir a quién le conviene y a quién no en cada nivel, y qué tiene que decidir cada cliente.\n' +
    'Antes de analizar buscá en Google las últimas novedades sobre calendario electoral, PASO, desdoblamiento, alianzas y candidaturas en Argentina, la provincia de Buenos Aires y Mar del Plata. Si encontrás algo que cambia la situación de hoy, usalo y decilo.\n' + SCN_REGLAS + '\n\n' +
    'Situación de hoy según el equipo, solo hechos de los últimos ' + SCN_DIAS + ' días (estado confirmado o en discusión, con fuente y fecha)\n' + JSON.stringify(C.base) + '\n\n' +
    'Antecedentes. Sirven como contexto histórico, por ejemplo resultados de elecciones anteriores, pero no son novedades\n' + JSON.stringify(C.historia) + '\n\n' +
    'Supuestos del escenario a simular\n' + (sup.length ? sup.map(s => '- ' + s).join('\n') : '- Ninguno. Simulá lo más probable si todo sigue como hoy.') + (otro ? '\n- Otro supuesto del equipo. ' + otro : '') + '\n\n' +
    'Clientes de la consultora (analizá a cada uno por su id)\n' + JSON.stringify(C.clientes) + '\n\n' +
    'Actores locales con más peso según el mapa del equipo\n' + JSON.stringify(C.actores) + '\n\n' +
    'Noticias políticas de los últimos 30 días leídas por el robot de la Agenda Mar del Plata. Son la fuente más fresca y tienen prioridad sobre lo que encuentres en Google\n' + JSON.stringify(C.notas) + '\n\n' +
    'Devolvé solo un JSON válido, sin texto antes ni después, con esta forma\n' + SCN_FORMA;
}
/** Pide a Gemini de 6 a 8 escenarios que valga la pena mirar según las novedades. */
function scnPromptProp(C, pals) {
  const lista = pals.map(p => ({ id: p.id, nivel: p.nivel, pregunta: p.q, opciones: (p.op || []).map(o => ({ id: o[0], texto: o[1] })) }));
  return 'Sos el analista político senior de Creativa Política, consultora de comunicación política de Mar del Plata (quinta sección electoral de la provincia de Buenos Aires). ' + scnFechaTxt(C.hoy, C.corte) +
    'Con la situación de hoy y las noticias proponé los escenarios para 2027 que el equipo tendría que analizar para anticipar decisiones. Pensá como estratega y cubrí también lo menos obvio. Buscá en Google las últimas novedades si hace falta.\n' + SCN_REGLAS + '\n\n' +
    'Palancas del simulador, cada una con sus opciones\n' + JSON.stringify(lista) + '\n\n' +
    'Situación de hoy según el equipo\n' + JSON.stringify(C.base) + '\n\n' +
    'Noticias políticas de los últimos 30 días de la Agenda Mar del Plata\n' + JSON.stringify((C.notas || []).slice(0, 40)) + '\n\n' + SCN_PROP_FIN;
}
function scnLimpiarProp(j, pals) {
  return ((j && j.propuestos) || []).filter(p => p && p.titulo).slice(0, 8).map(p => {
    const el = {};
    Object.keys(p.elecciones || {}).forEach(k => { const v = p.elecciones[k], q = pals.filter(x => x.id === k)[0]; if (q && (q.op || []).some(o => o[0] === v)) el[k] = v; });
    return { titulo: String(p.titulo).slice(0, 120), porQue: String(p.porQue || '').slice(0, 400), probabilidad: ['baja', 'media', 'alta'].indexOf(p.probabilidad) >= 0 ? p.probabilidad : 'media', elecciones: el, otro: String(p.otro || '').slice(0, 400) };
  }).filter(p => Object.keys(p.elecciones).length || p.otro);
}
function scnPromptBase(base, hoyS, corte, notas) {
  return 'Sos analista político de Creativa Política en Mar del Plata. ' + scnFechaTxt(hoyS, corte) +
    'Buscá en Google las novedades más recientes sobre el calendario electoral 2027 en Argentina (PASO nacionales, reforma electoral), la provincia de Buenos Aires (PASO bonaerenses, desdoblamiento, alianzas, candidaturas a gobernador) y Mar del Plata (candidaturas a intendente y alianzas).\n' + SCN_REGLAS + '\n' +
    'Esta es la lista actual del equipo\n' + JSON.stringify(base) + '\n' +
    'Noticias de los últimos 30 días de la Agenda Mar del Plata, que también cuentan como fuente\n' + JSON.stringify(notas || []) + '\n' +
    'Devolvé solo un JSON válido con esta forma {"base":[{"t":"el hecho en una o dos frases","estado":"confirmado|discusion","fecha":"AAAA-MM-DD de publicación de la nota","fuente":"nombre del medio","url":"link a la nota","nuevo":true}],"historia":[{"t":"antecedente útil","fecha":"AAAA-MM-DD","fuente":"","url":""}]}.\n' +
    'En base van solo hechos con fecha de publicación entre ' + corte + ' y ' + hoyS + '. Si no podés confirmar la fecha, no lo pongas en base. Resultados de elecciones pasadas y otros datos viejos que sirvan de contexto van en historia, como máximo 6.\n' +
    'Confirmado es solo lo que ya es ley, decreto o anuncio oficial. Lo demás es discusión. Mantené los hechos que siguen vigentes, corregí los que cambiaron y sumá los nuevos marcándolos con nuevo true (los demás con nuevo false). Entre 5 y 12 hechos en base.';
}
/** Gemini con búsqueda en Google. Si el modelo no la permite, usa el pedido común sin búsqueda. */
function scnBuscar(prompt) {
  const p = props(), key = p.GEMINI_KEY;
  if (!key) throw new Error('Falta la clave GEMINI_KEY en las propiedades del proyecto.');
  const modelos = [p.GEMINI_MODELO || MODELO, MODELO_RESPALDO].filter((m, i, a) => a.indexOf(m) === i);
  for (const modelo of modelos) {
    const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modelo + ':generateContent', {
      method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': key }, muteHttpExceptions: true,
      payload: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.3, maxOutputTokens: 16384 } })
    });
    if (res.getResponseCode() !== 200) { if (res.getResponseCode() === 429 || res.getResponseCode() >= 500) Utilities.sleep(10000); continue; }
    const d = JSON.parse(res.getContentText()), c = (d.candidates || [])[0] || {};
    const tx = ((c.content || {}).parts || []).map(x => x.text || '').join('');
    let j = null; try { j = JSON.parse(tx); } catch (e) { const m = tx.match(/\{[\s\S]*\}/); if (m) { try { j = JSON.parse(m[0]); } catch (e2) { } } }
    if (!j) continue;
    const vistos = {}, fuentes = (((c.groundingMetadata || {}).groundingChunks) || []).map(g => g.web).filter(w => w && w.uri && !vistos[w.uri] && (vistos[w.uri] = 1)).slice(0, 12).map(w => ({ t: w.title || w.uri, url: w.uri }));
    return { j: j, fuentes: fuentes, modelo: modelo, busqueda: true };
  }
  const j = gemini(prompt, true);
  return { j: j, fuentes: [], modelo: ultimoModelo, busqueda: false };
}

/* =========================================================================
   UTILIDADES
   ========================================================================= */

function props() { return PropertiesService.getScriptProperties().getProperties(); }
function dia(d) { return Utilities.formatDate(isNaN(d) ? new Date() : d, ZONA, 'yyyy-MM-dd'); }
function partes(s) { return String(s || '').split(',').map(x => x.trim()).filter(Boolean); }
function comillas(x) { return /\s/.test(x) ? '"' + x + '"' : x; }
function consulta(r) {
  const ctx = partes(r.contexto), ex = partes(r.excluir);
  return '"' + r.nombre + '"' + (ctx.length ? ' (' + ctx.map(comillas).join(' OR ') + ')' : '') + ex.map(x => ' -' + comillas(x)).join('');
}
function consultaSimple(r) { const ctx = partes(r.contexto); return r.nombre + (ctx[0] ? ' ' + ctx[0] : ''); }
function limpiarHtml(s) { return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(); }

/* =========================================================================
   AGENDA MAR DEL PLATA
   Cada mañana lee los medios de la ciudad y el Concejo Deliberante, se queda
   con lo político, lo valora con Gemini según el perfil de cada cliente que
   sigue la agenda de Mar del Plata y deja un informe diario en borrador.
   Los lunes suma el informe semanal. Escribe en las colecciones mdpAgenda y
   mdpInformes, que el tablero muestra en la sección Agenda Mar del Plata.
   ========================================================================= */

// Por cada fuente se prueba primero su feed propio y, si no responde, Google Noticias
const MDP_FUENTES = [
  { nombre: 'Concejo Deliberante', feeds: ['https://www.concejomdp.gov.ar/feed/'], sitio: 'concejomdp.gov.ar', todo: true },
  { nombre: 'SIBOM · Boletín Oficial', sibom: true, todo: true },
  { nombre: 'La Tecla Mar del Plata', feeds: ['https://www.lateclamardelplata.com.ar/rss', 'https://www.lateclamardelplata.com.ar/feed'], sitio: 'lateclamardelplata.com.ar', todo: true },
  { nombre: 'La Capital', feeds: ['https://www.lacapitalmdp.com/feed/'], sitio: 'lacapitalmdp.com' },
  { nombre: '0223', feeds: ['https://www.0223.com.ar/rss/', 'https://www.0223.com.ar/feed'], sitio: '0223.com.ar' },
  { nombre: 'Qué Digital', feeds: ['https://quedigital.com.ar/feed/'], sitio: 'quedigital.com.ar' },
  { nombre: 'El Marplatense', feeds: ['https://www.elmarplatense.com/feed/', 'https://www.elmarplatense.com/rss'], sitio: 'elmarplatense.com' },
  { nombre: 'Punto Noticias', feeds: ['https://puntonoticias.com/feed/'], sitio: 'puntonoticias.com' },
  { nombre: 'Mi8', feeds: ['https://mi8.com.ar/feed/'], sitio: 'mi8.com.ar' },
  { nombre: 'Letra P', feeds: [], sitio: 'letrap.com.ar', extra: '"Mar del Plata"' },
  { nombre: 'La Política Online', feeds: [], sitio: 'lapoliticaonline.com', extra: '"Mar del Plata"' }
];
// Palabras que dejan pasar una nota de un medio general. Las fuentes con todo:true pasan completas.
const MDP_POLITICA = /concej|deliberante|intendent|municipi|ordenanza|licitaci|concesi|presupuesto|tasa|osse|emsur|enosur|emvial|consorcio portuario|kicillof|provincia|legislatur|diputad|senad|elecci|candidat|2027|bloque|oficialismo|oposici|peronis|libertad avanza|\bpro\b|radical|ucr|acci[oó]n marplatense|uni[oó]n por la patria|fuerza patria|montenegro|neme|pulti|seguridad|polic[ií]a|fiscal|justicia|gremi|sindicat|paro|despid|protesta|reclamo/i;
const MDP_POLITICA_GN = '(Concejo OR concejal OR intendente OR Municipio OR ordenanza OR licitación OR Kicillof OR diputado OR senador OR elecciones OR oficialismo OR oposición OR seguridad)';
const MDP_MAX_ITEMS = 45;      // notas por corrida que pasan a Gemini
const MDP_LOTE = 12;           // notas por consulta a Gemini
const MDP_AMBITOS = ['concejo', 'ejecutivo', 'provincia', 'nacion', 'partidos', 'justicia', 'sociedad'];
const MDP_REGLAS = 'Reglas de escritura obligatorias. Español rioplatense, tono humano y directo, frases cortas. ' +
  'Prohibido usar dos puntos en cualquier texto. Nada de muletillas ni relleno (es importante destacar, en conclusión, en resumen). ' +
  'Evitá estructuras del tipo no es X sino Y o más que un X es un Y. El nombre de la consultora es siempre Creativa Política. ' +
  'Usá solo los datos que vienen en cada nota. No inventes cifras, fechas, expedientes, cargos ni citas.';

/** Agrega solo las tareas de la agenda, sin tocar las demás. Se ejecuta una vez. */
function instalarAgenda() {
  ScriptApp.getProjectTriggers().filter(t => ['agendaMdp', 'agendaMdpRonda', 'agendaMdpInforme', 'agendaMdpSemanal'].indexOf(t.getHandlerFunction()) >= 0).forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('agendaMdp').timeBased().atHour(6).nearMinute(40).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('agendaMdpRonda').timeBased().everyHours(3).create();
  ScriptApp.newTrigger('agendaMdpInforme').timeBased().atHour(7).nearMinute(45).everyDays(1).inTimezone(ZONA).create();
  ScriptApp.newTrigger('agendaMdpSemanal').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).nearMinute(20).inTimezone(ZONA).create();
  Logger.log('Listo. La Agenda Mar del Plata junta noticias cerca de las 6.40 y cada tres horas hasta la noche. El informe diario sale cerca de las 7.45 y el semanal los lunes cerca de las 8.20.');
  diagnosticoAgenda();
}

/** Prueba cada fuente y muestra cuántas notas políticas encuentra, sin escribir nada. */
function diagnosticoAgenda() {
  geminiCaido = '';
  Logger.log('Clientes que siguen la agenda de Mar del Plata: ' + (clientesMdp().map(c => c.nombre).join(', ') || 'ninguno. En el tablero, Resumen › Editar, elegí Mar del Plata en Agenda local.'));
  if (!props().GEMINI_KEY) Logger.log('Gemini · FALTA la clave GEMINI_KEY');
  else { try { gemini('Respondé solo con la palabra listo.', false); Logger.log('Gemini · responde bien'); } catch (e) { Logger.log('Gemini · NO responde · ' + e.message); } }
  try { Logger.log('Firestore · la agenda tiene ' + mdpConsulta(null, ['fecha']).length + ' novedades guardadas'); } catch (e) { Logger.log('Firestore · ERROR ' + e.message); }
  mdpTodasLasFuentes().forEach(f => {
    try { const r = mdpLeerFuente(f, 2); Logger.log(f.nombre + ' · ' + r.via + ' · ' + r.items.length + ' notas políticas'); }
    catch (e) { Logger.log(f.nombre + ' · ERROR ' + e.message); }
  });
}

/** Corre la agenda una vez, para probar sin esperar a la mañana. */
function probarAgenda() { agendaMdp(); }

/** Trae las notas de los últimos 7 días de todos los medios. Sirve para completar una semana que quedó corta. */
function recuperarSemana() { agendaMdpCorrer(false, 7); }

/** Escribe el informe diario ya mismo, para probar. */
function probarInforme() { agendaMdpInforme(); }

/** Escribe el informe semanal ya mismo, para probar. */
function probarSemanal() { agendaMdpSemanal(); }

function agendaMdp() { agendaMdpCorrer(false); }

/** Informe diario. Corre aparte de la lectura para tener tiempo de escribir un informe completo. */
function agendaMdpInforme() {
  geminiCaido = '';
  const hoy = dia(new Date());
  mdpAnotarInforme('informe', () => mdpInformes('diario', dia(new Date(Date.now() - 864e5)), hoy, hoy, clientesMdp()));
}

/** Informe semanal de lunes a domingo anterior. */
function agendaMdpSemanal() {
  geminiCaido = '';
  mdpAnotarInforme('semanal', () => mdpInformes('semanal', dia(new Date(Date.now() - 7 * 864e5)), dia(new Date(Date.now() - 864e5)), dia(new Date()), clientesMdp()));
}

function mdpAnotarInforme(campo, fn) {
  let error = '';
  try { fn(); Logger.log('Informe ' + (campo === 'informe' ? 'diario' : 'semanal') + ' · escrito'); }
  catch (e) { error = String(e.message || e).slice(0, 300); Logger.log('Informe ' + (campo === 'informe' ? 'diario' : 'semanal') + ' · no se pudo escribir · ' + error); }
  const campos = {}; campos[campo] = error; campos[campo + 'At'] = Date.now();
  try { fsUpdate('config/agendaMdp', campos); } catch (e) { /* todavía no hay estado guardado */ }
}

/** Ronda de durante el día. Suma las noticias nuevas sin rehacer el informe. De noche no hace nada. */
function agendaMdpRonda() {
  const h = Number(Utilities.formatDate(new Date(), ZONA, 'H'));
  if (h < 8 || h > 22) return;
  agendaMdpCorrer(true);
}

function agendaMdpCorrer(esRonda, diasAtras) {
  geminiCaido = '';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const inicio = Date.now(), hoy = dia(new Date()), lunes = Utilities.formatDate(new Date(), ZONA, 'u') === '1';
    const clientes = clientesMdp();
    const previo = fsGet('config/agendaMdp') || {};
    const estado = { ultima: Date.now(), fuentes: {}, nuevas: 0, ronda: esRonda, informe: previo.informe || '', informeAt: previo.informeAt || 0, semanal: previo.semanal || '', semanalAt: previo.semanalAt || 0 };
    const vistas = mdpVistas();
    mdpDescartes().forEach(d => vistas.add(d.u)); // notas que Gemini descartó antes de que existiera la marca descartada
    const porFuente = [];
    mdpTodasLasFuentes().forEach(f => {
      try {
        const r = mdpLeerFuente(f, diasAtras || (lunes ? 3 : 2));
        const nuevos = r.items.filter(m => !vistas.has(m.url) && !vistas.has(mdpClave(m.titulo)));
        nuevos.forEach(m => { vistas.add(m.url); vistas.add(mdpClave(m.titulo)); });
        porFuente.push(nuevos);
        estado.fuentes[f.nombre] = { ok: true, via: r.via, encontradas: r.items.length, nuevas: nuevos.length, guardadas: 0 };
        nuevos.forEach(m => { m._fuente = f.nombre; });
      } catch (e) {
        estado.fuentes[f.nombre] = { ok: false, error: String(e && e.message || e).slice(0, 300) };
      }
    });

    // 1. Todo lo nuevo se guarda ya, sin esperar a Gemini. Así todos los medios aparecen en la agenda y en el informe
    //    aunque Gemini esté saturado o no llegue a analizar todo.
    const todas = [];
    for (let k = 0; todas.length < 300 && porFuente.some(l => l.length > k); k++) porFuente.forEach(l => { if (l[k] && todas.length < 300) todas.push(l[k]); });
    const ok = mdpEscribirResultado(todas.map(mdpBase));
    todas.forEach((m, i) => { if (ok[i] && estado.fuentes[m._fuente]) estado.fuentes[m._fuente].guardadas++; });
    const escritas = ok.filter(Boolean).length;

    // 2. Gemini analiza lo pendiente, alternando medios. Lo que no es político queda oculto y lo que no alcanza se analiza en la ronda siguiente.
    let analizadas = 0, descartadas = 0, pendientes = [];
    try { pendientes = mdpRepartirPorMedio(mdpConsulta({ fieldFilter: { field: { fieldPath: 'valorada' }, op: 'EQUAL', value: { booleanValue: false } } }).sort((x, y) => String(y.fecha).localeCompare(String(x.fecha))), 500); }
    catch (e) { estado.gemini = { ok: false, error: 'No se pudieron leer las notas pendientes · ' + e.message.slice(0, 200) }; }
    const aAnalizar = pendientes.slice(0, MDP_MAX_ITEMS);
    aAnalizar.forEach(m => { if (Date.now() - inicio < 60 * 1000) mdpAmpliar(m); });
    try {
      for (let i = 0; i < aAnalizar.length; i += MDP_LOTE) {
        if (Date.now() - inicio > 4.6 * 60 * 1000) break; // margen ante el límite de 6 minutos
        if (i) Utilities.sleep(PAUSA_GEMINI_MS);
        const lote = aAnalizar.slice(i, i + MDP_LOTE);
        const r = mdpValorar(lote, clientes);
        const cambios = r.valoradas.map(v => { const id = lote[v._i]._id; delete v._i; return { id: id, campos: Object.assign(v, { valorada: true, texto: '' }) }; })
          .concat(r.descartadas.map(i => ({ id: lote[i]._id, campos: { valorada: true, descartada: true } })));
        mdpActualizar(cambios);
        analizadas += cambios.length; descartadas += r.descartadas.length;
      }
    } catch (e) { estado.gemini = { ok: false, error: e.message.slice(0, 300) }; }
    estado.nuevas = escritas;
    estado.analizadas = analizadas;
    estado.descartadas = descartadas;
    estado.pendientes = Math.max(0, pendientes.length - analizadas);
    const candidatos = todas;
    estado.candidatas = candidatos.length;
    fsSet('config/agendaMdp', estado);
    Logger.log('Agenda Mar del Plata · ' + escritas + ' notas nuevas guardadas · ' + analizadas + ' analizadas por Gemini · ' + descartadas + ' descartadas por no ser políticas · ' + estado.pendientes + ' quedan para la próxima ronda');
    Object.keys(estado.fuentes).forEach(k => { const f = estado.fuentes[k]; Logger.log(k + ' · ' + (f.ok ? f.via + ' · ' + f.encontradas + ' notas políticas · ' + f.guardadas + ' nuevas guardadas' : 'ERROR ' + f.error)); });
    if (estado.gemini) Logger.log('Gemini · NO respondió · ' + estado.gemini.error);
    if (!clientes.length) Logger.log('Ningún cliente tiene marcada la agenda de Mar del Plata. Se escribe solo la lectura general.');
  } finally { lock.releaseLock(); }
}

/* ---------- Lectura de fuentes ---------- */
/** Las fuentes fijas más las que el equipo suma desde el tablero (Agenda Mar del Plata › Fuentes). */
function mdpTodasLasFuentes() {
  let extra = [];
  try { extra = (fsGet('config/agendaFuentes') || {}).lista || []; } catch (e) { Logger.log('Fuentes sumadas · no se pudieron leer · ' + e.message); }
  const fijas = MDP_FUENTES.map(f => f.nombre);
  return MDP_FUENTES.concat(extra.filter(x => x && x.nombre && x.sitio && fijas.indexOf(x.nombre) < 0).map(x => ({
    nombre: String(x.nombre).slice(0, 80),
    feeds: x.feed ? [String(x.feed)] : [],
    sitio: String(x.sitio).replace(/^www\./, ''),
    todo: x.tipo === 'todo',
    extra: x.tipo === 'nacional' ? '"Mar del Plata"' : ''
  })));
}

function mdpLeerFuente(f, dias) {
  const desde = dia(new Date(Date.now() - dias * 864e5));
  if (f.sibom) return { via: 'SIBOM', items: mdpSibom(dias + 2).map(m => Object.assign(m, { medio: 'Boletín Oficial municipal' })) };
  const filtrar = lista => lista.filter(m => m.url && m.titulo && m.fecha >= desde && (f.todo || MDP_POLITICA.test(m.titulo + ' ' + m.texto)))
    .map(m => Object.assign(m, { medio: f.nombre }));
  for (const url of f.feeds) {
    try {
      const items = mdpFeed(url);
      if (items.length) return { via: 'feed propio', items: filtrar(items) };
    } catch (e) { /* se prueba la siguiente opción */ }
  }
  const q = 'site:' + f.sitio + ' ' + (f.extra || '') + ' ' + (f.todo ? '' : MDP_POLITICA_GN) + ' when:' + dias + 'd';
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q.replace(/\s+/g, ' ').trim()) + '&hl=es-419&gl=AR&ceid=AR:es-419';
  const items = mdpFeed(url).map(m => {
    const corte = m.titulo.lastIndexOf(' - ');
    return Object.assign(m, { titulo: corte > 20 ? m.titulo.slice(0, corte) : m.titulo });
  });
  return { via: 'Google Noticias', items: filtrar(items) };
}

function mdpFeed(url) {
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (Creativa Politica monitoreo)' } });
  if (res.getResponseCode() !== 200) throw new Error('respondió ' + res.getResponseCode());
  const raiz = XmlService.parse(res.getContentText()).getRootElement();
  const atom = XmlService.getNamespace('http://www.w3.org/2005/Atom');
  const canal = raiz.getChild('channel');
  if (canal) {
    return canal.getChildren('item').map(it => ({
      titulo: limpiarHtml(it.getChildText('title') || ''),
      url: (it.getChildText('link') || '').trim(),
      fecha: dia(new Date(it.getChildText('pubDate') || Date.now())),
      texto: limpiarHtml(it.getChildText('description') || '').slice(0, 1200)
    }));
  }
  return raiz.getChildren('entry', atom).map(it => {
    const l = it.getChild('link', atom);
    return {
      titulo: limpiarHtml(it.getChildText('title', atom) || ''),
      url: l ? l.getAttribute('href').getValue() : '',
      fecha: dia(new Date(it.getChildText('updated', atom) || it.getChildText('published', atom) || Date.now())),
      texto: limpiarHtml(it.getChildText('summary', atom) || it.getChildText('content', atom) || '').slice(0, 1200)
    };
  });
}

/* ---------- SIBOM, Boletín Oficial municipal ----------
   La dirección de la página de General Pueyrredon en SIBOM se carga una vez en la
   propiedad SIBOM_URL. El robot busca ahí los boletines más nuevos, entra a cada
   uno y toma cada decreto, ordenanza o resolución como una novedad. */
function mdpSibom(dias) {
  const url = (props().SIBOM_URL || '').trim();
  if (!url) throw new Error('Falta la propiedad SIBOM_URL con la página de General Pueyrredon en SIBOM');
  const base = (url.match(/^https?:\/\/[^/]+/) || [''])[0];
  const traer = u => {
    const r = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (Creativa Politica monitoreo)' } });
    if (r.getResponseCode() !== 200) throw new Error('SIBOM respondió ' + r.getResponseCode());
    return r.getContentText();
  };
  const html = traer(url);
  const desde = dia(new Date(Date.now() - dias * 864e5));
  // Enlaces a boletines con su texto (número y fecha)
  const boletines = [], vistos = new Set();
  const re = /<a[^>]+href=["']([^"']*bulletin[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && boletines.length < 12) {
    const href = m[1].startsWith('http') ? m[1] : base + (m[1].startsWith('/') ? '' : '/') + m[1];
    if (vistos.has(href)) continue;
    vistos.add(href);
    // La fecha se busca en el texto del enlace y en lo que sigue hasta el próximo enlace
    const resto = html.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const hasta = resto.search(/<a[\s>]/i);
    const despues = limpiarHtml(hasta >= 0 ? resto.slice(0, hasta) : resto);
    boletines.push({ url: href, fecha: mdpFechaTexto(limpiarHtml(m[2])) || mdpFechaTexto(despues) });
  }
  if (!boletines.length) throw new Error('No encontré enlaces a boletines en SIBOM_URL. Revisá que sea la página de General Pueyrredon');
  const recientes = boletines.filter(b => !b.fecha || b.fecha >= desde).slice(0, 2);
  const out = [];
  recientes.forEach(b => {
    const texto = limpiarHtml(traer(b.url));
    const fecha = b.fecha || mdpFechaTexto(texto) || dia(new Date());
    const normas = texto.split(/(?=\b(?:Decreto|Ordenanza|Resoluci[oó]n|Comunicaci[oó]n|Disposici[oó]n|Decreto-Ordenanza)\s+(?:N[°º.]*\s*)?\d)/i)
      .map(s => s.trim()).filter(s => /^(Decreto|Ordenanza|Resoluci|Comunicaci|Disposici)/i.test(s) && s.length > 30);
    normas.slice(0, 40).forEach((n, i) => out.push({
      titulo: n.slice(0, 200), url: b.url + '#norma-' + i, fecha: fecha, texto: n.slice(0, 1200)
    }));
  });
  return out;
}
function mdpFechaTexto(s) {
  const d = String(s || '').match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
  if (d) return d[3] + '-' + d[2].padStart(2, '0') + '-' + d[1].padStart(2, '0');
  const meses = { enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12 };
  const l = String(s || '').toLowerCase().match(/(\d{1,2}) de (enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre) de (\d{4})/);
  return l ? l[3] + '-' + String(meses[l[2]]).padStart(2, '0') + '-' + l[1].padStart(2, '0') : '';
}

/** Trae la bajada y el primer párrafo de la nota para que Gemini tenga más que el título. */
function mdpAmpliar(m) {
  if (/news\.google\.com/.test(m.url) || (m.texto || '').length > 400) return;
  try {
    const res = UrlFetchApp.fetch(m.url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (Creativa Politica monitoreo)' } });
    if (res.getResponseCode() !== 200) return;
    const html = res.getContentText().slice(0, 400000);
    const meta = (html.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]+content=["']([^"']+)/i) || [])[1] || '';
    const parrafos = (html.match(/<p[^>]*>[\s\S]*?<\/p>/gi) || []).map(limpiarHtml).filter(t => t.length > 80).slice(0, 3).join(' ');
    m.texto = (limpiarHtml(meta) + ' ' + parrafos).trim().slice(0, 1500) || m.texto;
  } catch (e) { /* queda con lo que trajo el feed */ }
}

/* ---------- Valoración con Gemini ---------- */
function mdpValorar(lote, clientes) {
  const perfiles = clientes.map(c => ({ id: c.id, nombre: c.nombre, cargo: c.cargo, espacio: c.espacio, funcionario: c.funcionario, ejesOpinar: c.ejesOpinar, temasEvitar: c.temasEvitar, aliados: c.aliados, pregunta: c.pregunta }));
  const notas = lote.map((m, i) => ({ i: i, medio: m.medio, fecha: m.fecha, titulo: m.titulo, texto: (m.texto || '').slice(0, 1200) }));
  const prompt =
    'Sos analista de monitoreo político de Creativa Política, consultora de Mar del Plata (partido de General Pueyrredon). ' +
    'Leé estas notas y quedate solo con las que tienen peso político local (Concejo Deliberante, Ejecutivo municipal, Provincia o Nación con efecto en la ciudad, partidos y dirigentes, justicia y seguridad, reclamos sociales o sectoriales). ' +
    'Policiales sueltos, deportes, espectáculos y servicios sin dimensión política van con relevante false. ' +
    'Algunas notas traen solo el título. Si el título habla de política, gestión municipal, el Concejo, dirigentes o conflictos de la ciudad, marcala relevante igual.\n' +
    MDP_REGLAS + '\n' +
    'Para cada nota devolvé un objeto con i (el mismo número), relevante (true o false) y, si es relevante, ' +
    'titulo (máximo 200 caracteres, redactado por vos), resumen (dos a cuatro frases con los hechos de la nota), ' +
    'ambito (uno de ' + MDP_AMBITOS.join(', ') + '), impacto (alto, medio o bajo), temas (texto con uno a cuatro temas separados por coma), ' +
    'actores (texto con personas, bloques u organismos separados por coma), expediente (vacío si la nota no lo dice), ' +
    'proximo (qué sigue, vacío si no se sabe), proxFecha (AAAA-MM-DD solo si la nota la dice, si no vacío) y lecturas. ' +
    'lecturas es un objeto con una clave por cada cliente (su id) y la clave general. Cada valor es un objeto con s (opinar, esperar o evitar), ' +
    'angulo (la línea concreta que le conviene tomar o por qué conviene callar, pensada desde su cargo, ejes, temas a evitar y aliados) y riesgo (qué puede salir mal). ' +
    'Si un cliente es funcionario judicial nunca le sugieras opinar sobre causas en trámite ni nombrar empresas o personas que puedan ser investigadas.\n' +
    'Devolvé solo un arreglo JSON.\n\nClientes\n' + JSON.stringify(perfiles) + '\n\nNotas\n' + JSON.stringify(notas);
  const r = gemini(prompt, true);
  const lista = Array.isArray(r) ? r : (r && Array.isArray(r.notas) ? r.notas : null);
  if (!lista) throw new Error('Gemini devolvió una respuesta que no se pudo leer. Se reintenta en la ronda siguiente');
  const ids = clientes.map(c => c.id).concat('general');
  const txt = (v, n) => String(v || '').replace(/:/g, ',').replace(/\s+/g, ' ').trim().slice(0, n);
  const descartadas = lista.filter(x => x && x.relevante === false && lote[x.i]).map(x => x.i);
  const valoradas = lista.filter(x => x && x.relevante && lote[x.i]).map(x => {
    const m = lote[x.i], lect = {};
    ids.forEach(id => {
      const l = (x.lecturas || {})[id];
      if (!l) return;
      lect[id] = { s: ['opinar', 'esperar', 'evitar'].includes(l.s) ? l.s : 'esperar', angulo: txt(l.angulo, 500), riesgo: txt(l.riesgo, 300) };
    });
    return {
      fecha: m.fecha, url: String(m.url).slice(0, 600), medio: m.medio,
      titulo: txt(x.titulo || m.titulo, 220), resumen: txt(x.resumen, 1500),
      ambito: MDP_AMBITOS.includes(x.ambito) ? x.ambito : 'sociedad', impacto: ['alto', 'medio', 'bajo'].includes(x.impacto) ? x.impacto : 'medio',
      temas: txt(x.temas, 200), actores: txt(x.actores, 240), expediente: txt(x.expediente, 40),
      proximo: txt(x.proximo, 240), proxFecha: /^\d{4}-\d{2}-\d{2}$/.test(x.proxFecha || '') ? x.proxFecha : '',
      lecturas: lect, _i: x.i
    };
  });
  return { valoradas: valoradas, descartadas: descartadas };
}

/** Novedad tal como llega del medio, antes del análisis de Gemini. */
function mdpBase(m) {
  const t = (m.titulo + ' ' + (m.texto || '')).toLowerCase();
  const ambito = m.medio === 'Boletín Oficial municipal' ? 'ejecutivo'
    : /concej|deliberante|sesi[oó]n|expediente|comisi[oó]n de/.test(t) ? 'concejo'
    : /kicillof|provincia|legislatur|bonaerense/.test(t) ? 'provincia'
    : /milei|naci[oó]n|gobierno nacional|casa rosada/.test(t) ? 'nacion'
    : /justicia|fiscal|juez|tribunal|polic[ií]a|seguridad/.test(t) ? 'justicia'
    : /intendent|municipi|montenegro|neme|secretar|osse|emsur|emvial/.test(t) ? 'ejecutivo'
    : /peronis|libertad avanza|\bucr\b|radical|\bpro\b|interna|candidat|elecci|bloque/.test(t) ? 'partidos' : 'sociedad';
  return {
    fecha: m.fecha, url: String(m.url).slice(0, 600), medio: m.medio, titulo: String(m.titulo || '').slice(0, 220),
    resumen: String(m.texto || '').replace(/\s+/g, ' ').trim().slice(0, 500), texto: String(m.texto || '').slice(0, 1200),
    ambito: ambito, impacto: 'medio', temas: '', actores: '', expediente: '', proximo: '', proxFecha: '', lecturas: {}, valorada: false
  };
}

/** Escribe las novedades sin pisar las que ya existen. Devuelve, por cada una, si se guardó. */
function mdpEscribirResultado(items) {
  if (!items.length) return [];
  const ahora = Date.now();
  const writes = items.map(m => ({ update: { name: FS.replace('https://firestore.googleapis.com/v1/', '') + '/mdpAgenda/' + mdpIdNovedad(m), fields: toFs(Object.assign({}, m, { origen: 'robot', autor: 'robot', at: ahora })).mapValue.fields }, currentDocument: { exists: false } }));
  const ok = [];
  for (let i = 0; i < writes.length; i += 400) {
    const r = fetchFs('POST', FS.replace('/documents', '/documents:batchWrite'), { writes: writes.slice(i, i + 400) }) || {};
    (r.status || writes.slice(i, i + 400).map(() => ({}))).forEach(st => ok.push(!st || !st.code));
  }
  return ok;
}
function mdpIdNovedad(m) { return 'ag-' + m.fecha.replace(/-/g, '') + '-' + Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, m.url).map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('').slice(0, 12); }

/** Completa novedades ya guardadas con el análisis de Gemini. */
function mdpActualizar(cambios) {
  if (!cambios.length) return;
  const writes = cambios.filter(c => c.id).map(c => ({
    update: { name: FS.replace('https://firestore.googleapis.com/v1/', '') + '/mdpAgenda/' + c.id, fields: toFs(c.campos).mapValue.fields },
    updateMask: { fieldPaths: Object.keys(c.campos) }, currentDocument: { exists: true }
  }));
  if (writes.length) fetchFs('POST', FS.replace('/documents', '/documents:batchWrite'), { writes: writes });
}

/* ---------- Informes diario y semanal ---------- */
function mdpInformes(tipo, desde, hasta, fecha, clientes) {
  // Se reparte entre medios para que el informe no quede tomado por los dos o tres que más publican
  const items = mdpRepartirPorMedio(mdpAgendaEntre(desde, hasta), tipo === 'diario' ? 90 : 140);
  if (!items.length) throw new Error('no hay novedades entre el ' + desde + ' y el ' + hasta);
  const destinos = clientes.map(c => ({ id: c.id, nombre: c.nombre, perfil: c })).concat([{ id: 'general', nombre: 'Lectura general', perfil: null }]);
  destinos.forEach((d, n) => {
    const id = 'inf-' + tipo + '-' + d.id + '-' + fecha;
    const previo = fsGet('mdpInformes/' + id);
    if (previo && previo.estado && previo.estado !== 'borrador') return; // ya aprobado o enviado, no se toca
    if (n) Utilities.sleep(PAUSA_GEMINI_MS);
    const muestra = items.map(a => ({ fecha: a.fecha, medio: a.medio, titulo: a.titulo, resumen: String(a.resumen || '').slice(0, tipo === 'diario' ? 900 : 500), ambito: a.ambito, impacto: a.impacto, actores: a.actores, temas: a.temas, expediente: a.expediente, proximo: a.proximo, proxFecha: a.proxFecha, lectura: (a.lecturas || {})[d.id] || null }));
    const prompt = mdpPromptInforme(tipo, d, desde, hasta, muestra);
    let texto = String(gemini(prompt, false) || '').replace(/^```[a-z]*\n?|```$/g, '').replace(/:(?!\/\/)/g, ',').trim();
    if (texto) texto += mdpListaFuentes(items);
    if (!texto) return;
    fsSet('mdpInformes/' + id, {
      tipo: tipo, fecha: fecha, cid: d.id, estado: 'borrador', origen: 'robot', at: Date.now(),
      titulo: tipo === 'diario' ? 'Informe diario · ' + mdpDiaLargo(fecha) : 'Semana del ' + mdpDiaCorto(desde) + ' al ' + mdpDiaCorto(hasta),
      texto: texto.slice(0, 20000)
    });
  });
}

/** Arma el pedido a Gemini para un informe completo, pensado como entregable para el cliente. */
function mdpPromptInforme(tipo, d, desde, hasta, muestra) {
  const diario = tipo === 'diario';
  const perfil = d.perfil;
  const para = perfil
    ? 'para ' + d.nombre + ' (' + [perfil.cargo, perfil.espacio].filter(Boolean).join(', ') + '). Ejes sobre los que opina ' + (perfil.ejesOpinar || 'sin cargar') +
      '. Temas a evitar ' + (perfil.temasEvitar || 'sin cargar') + '. Aliados y adversarios ' + (perfil.aliados || 'sin cargar') + '. ' +
      (perfil.funcionario ? 'Es funcionario judicial, nunca le sugieras opinar sobre causas en trámite. ' : '')
    : 'como lectura general para el equipo y los clientes de la consultora. ';
  const secciones = diario ? [
    '## Panorama del día. Un párrafo de cinco a siete frases que cuente de qué se habló en la política marplatense y por qué importa.',
    '## Los temas que dominan la agenda. Entre tres y seis temas, cada uno con un subtítulo ### propio. En cada tema contá qué pasó, quiénes intervinieron y qué dijo cada uno, cómo lo trató cada medio si lo cubrió más de uno, qué está en juego y para quién. Un párrafo de cuatro a seis frases por tema.',
    '## Concejo Deliberante. Sesiones, comisiones, expedientes y votaciones, con el número de expediente cuando la nota lo trae. Si no hubo nada, decilo en una frase.',
    '## Municipio y Provincia. Gestión, anuncios, conflictos y la relación con la Provincia y la Nación.',
    '## Quién gana y quién pierde. Viñetas con los dirigentes, bloques u organismos que ganaron o perdieron protagonismo, con el motivo.',
    perfil ? '## Qué hacer con esto. Para cada tema relevante una viñeta que empiece con **Conviene opinar**, **Esperar** o **Mejor no tocar**, seguida de la línea concreta que conviene tomar o del motivo para callar, y del riesgo.' : '## Lectura para la consultora. Viñetas con **Conviene opinar**, **Esperar** o **Mejor no tocar** para cada tema, pensadas para un dirigente local tipo.',
    '## Qué sigue. Viñetas con lo que viene, con fecha cuando la nota la dice.'
  ] : [
    '## La semana en dos párrafos. Qué marcó la semana y qué cambió respecto de la anterior si los datos lo permiten.',
    '## Los grandes temas de la semana. Entre cuatro y ocho temas, cada uno con un subtítulo ### propio. En cada uno contá cómo evolucionó durante la semana, quiénes intervinieron, cómo lo cubrieron los distintos medios y qué está en juego. Un párrafo de cinco a ocho frases por tema.',
    '## El Concejo en la semana. Sesiones, comisiones, expedientes que entraron y lo que se aprobó o rechazó.',
    '## Municipio y Provincia. Gestión, anuncios y conflictos de la semana.',
    '## Actores de la semana. Viñetas con quién ganó y quién perdió protagonismo, con el motivo.',
    '## Temas que crecen. Viñetas con los asuntos que empiezan a aparecer y pueden escalar.',
    perfil ? '## Sobre qué opinar esta semana. Para cada tema una viñeta que empiece con **Conviene opinar**, **Esperar** o **Mejor no tocar**, con la línea concreta y el riesgo.' : '## Lectura para la consultora. Viñetas con **Conviene opinar**, **Esperar** o **Mejor no tocar** por tema.',
    '## Qué viene. Agenda de la semana próxima con fechas cuando las notas las traen.'
  ];
  return 'Sos jefe de monitoreo de Creativa Política. Escribí el informe ' + (diario ? 'diario' : 'semanal') + ' de la agenda política de Mar del Plata ' + para +
    'Período del ' + desde + ' al ' + hasta + '.\n' + MDP_REGLAS + '\n' +
    'Es un entregable para el cliente. Tiene que ser completo, con contexto y análisis, no una lista de titulares. Nombrá a las personas, bloques y medios. ' +
    'Usá novedades de todos los medios que aparecen, no solo de los que más publican. Si varios medios cubren lo mismo, juntalo en un solo tema y marcá las diferencias de enfoque. Distinguí hechos de interpretaciones.\n' +
    'Formato. Subtítulos con ## y ###, viñetas con un guion al inicio, doble asterisco para resaltar. No agregues una sección de fuentes, se suma aparte.\n' +
    'Secciones, en este orden.\n' + secciones.join('\n') + '\n' +
    'Extensión entre ' + (diario ? '700 y 1000' : '1300 y 1800') + ' palabras.\n' +
    'Devolvé solo el texto del informe.\n\nNovedades\n' + JSON.stringify(muestra);
}

/** Primero entran todas las novedades de impacto alto, después las de impacto medio y al final las de bajo.
    Dentro de cada nivel se alterna entre medios, para que un medio que publica mucho no tape a los demás. */
function mdpRepartirPorMedio(items, max) {
  const out = [];
  ['alto', 'medio', 'bajo'].forEach(nivel => {
    const grupos = {}, orden = [];
    items.filter(a => (['alto', 'medio', 'bajo'].indexOf(a.impacto) >= 0 ? a.impacto : 'medio') === nivel).forEach(a => {
      const m = a.medio || 'Otros'; if (!grupos[m]) { grupos[m] = []; orden.push(m); } grupos[m].push(a);
    });
    for (let k = 0; out.length < max && orden.some(m => grupos[m].length > k); k++) {
      orden.forEach(m => { if (grupos[m][k] && out.length < max) out.push(grupos[m][k]); });
    }
  });
  return out;
}

/** Lista de notas usadas, agrupadas por medio, con su enlace. */
function mdpListaFuentes(items) {
  const porMedio = {};
  items.forEach(a => { if (!a.url) return; const m = a.medio || 'Otros'; (porMedio[m] = porMedio[m] || []).push(a); });
  const medios = Object.keys(porMedio);
  if (!medios.length) return '';
  return '\n\n## Fuentes\n' + medios.map(m => '### ' + m + '\n' + porMedio[m].map(a => '- [' + String(a.titulo || 'Nota').replace(/[\[\]]/g, '') + '](' + a.url + ')').join('\n')).join('\n');
}

/* ---------- Firestore y utilidades de la agenda ---------- */
function clientesMdp() {
  return fsList('clientes').filter(c => c.data.estado !== 'archivado' && c.data.plaza === 'mdp')
    .map(c => ({ id: c.id, nombre: c.data.nombre || '', cargo: c.data.cargo || '', espacio: c.data.espacio || '', funcionario: c.data.funcionario || '', ejesOpinar: c.data.ejesOpinar || '', temasEvitar: c.data.temasEvitar || '', aliados: c.data.aliados || '', pregunta: c.data.pregunta || '' }));
}
function mdpConsulta(where, campos) {
  const q = { structuredQuery: { from: [{ collectionId: 'mdpAgenda' }], limit: 2000 } };
  if (where) q.structuredQuery.where = where;
  if (campos) q.structuredQuery.select = { fields: campos.map(f => ({ fieldPath: f })) };
  const r = fetchFs('POST', FS + ':runQuery', q) || [];
  return r.filter(x => x.document).map(x => Object.assign(fromFs({ mapValue: { fields: x.document.fields || {} } }), { _id: x.document.name.split('/').pop() }));
}
/** Notas que Gemini ya descartó en los últimos 20 días. */
function mdpDescartes() {
  const desde = dia(new Date(Date.now() - 20 * 864e5));
  try { return ((fsGet('config/agendaDescartes') || {}).lista || []).filter(d => d && d.u && (!d.f || d.f >= desde)); }
  catch (e) { return []; }
}
function mdpVistas() {
  const desde = dia(new Date(Date.now() - 20 * 864e5)), out = new Set();
  mdpConsulta({ fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: desde } } }, ['url', 'titulo'])
    .forEach(a => { if (a.url) out.add(a.url); if (a.titulo) out.add(mdpClave(a.titulo)); });
  return out;
}
function mdpAgendaEntre(desde, hasta) {
  const orden = { alto: 0, medio: 1, bajo: 2 };
  return mdpConsulta({ compositeFilter: { op: 'AND', filters: [
    { fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: desde } } },
    { fieldFilter: { field: { fieldPath: 'fecha' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: hasta } } }
  ] } }).filter(a => !a.descartada).sort((a, b) => (orden[a.impacto] ?? 1) - (orden[b.impacto] ?? 1) || String(b.fecha).localeCompare(String(a.fecha)));
}
function mdpClave(t) { return 't:' + String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 90); }
const MDP_DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MDP_MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function mdpDiaLargo(f) { const d = new Date(f + 'T12:00:00'); return MDP_DIAS[d.getDay()] + ' ' + d.getDate() + ' de ' + MDP_MESES[d.getMonth()]; }
function mdpDiaCorto(f) { const d = new Date(f + 'T12:00:00'); return d.getDate() + ' de ' + MDP_MESES[d.getMonth()]; }

/* =========================================================================
   MAPA DE PODER
   Lee las notas ya analizadas de la Agenda Mar del Plata, saca los actores
   locales que aparecen y las alianzas o conflictos entre ellos.
   El robot solo propone. Los actores nuevos quedan "detectados" hasta que el
   equipo los aprueba en el tablero, y nunca toca relaciones ni notas del equipo.
   ========================================================================= */
const PODER_TIPOS = ['concejal', 'funcionario', 'legislador', 'partido', 'gremio', 'camara', 'empresa', 'club', 'fomento', 'iglesia', 'justicia', 'organizacion', 'persona'];
const PODER_LOTE = 15;

/** Instala solo la tarea del mapa de poder, sin tocar las demás. */
function instalarPoder() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'mapaPoder').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('mapaPoder').timeBased().atHour(9).nearMinute(10).everyDays(1).inTimezone(ZONA).create();
  Logger.log('Listo. El mapa de poder busca actores nuevos todos los días cerca de las 9.10.');
}
/** Primera carga. Lee los últimos 30 días. Si queda trabajo, se puede ejecutar otra vez y sigue donde quedó. */
function sembrarPoder() { poderCorrer(30); }
/** Pasa los vínculos de actores unidos al actor que quedó. Se puede ejecutar a mano cuando quieras. */
function repararUniones() {
  const actores = {}, vinculos = {};
  fsList('actores').forEach(d => actores[d.id] = d.data);
  fsList('vinculos').forEach(d => vinculos[d.id] = d.data);
  const n = poderRepararUniones(actores, vinculos);
  Logger.log(n ? 'Listo. ' + n + (n > 1 ? ' vínculos pasaron' : ' vínculo pasó') + ' al actor que quedó después de unir repetidos.' : 'Listo. No había vínculos colgados de actores unidos.');
}
function probarPoder() { poderCorrer(3); }
function mapaPoder() { poderCorrer(3); }

function poderSlug(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60); }
function poderIdVinc(a, b, t) { return 'v-' + [a, b].sort().join('--') + '-' + t; }

function poderCorrer(dias) {
  geminiCaido = '';
  const t0 = Date.now(), desde = dia(new Date(Date.now() - dias * 864e5));
  const notas = mdpConsulta({ fieldFilter: { field: { fieldPath: 'fecha' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: desde } } },
    ['fecha', 'titulo', 'resumen', 'medio', 'url', 'actores', 'valorada', 'descartada', 'poderVisto'])
    .filter(a => a.valorada && !a.descartada && !a.poderVisto).sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  const actores = {}, vinculos = {};
  fsList('actores').forEach(d => actores[d.id] = d.data);
  fsList('vinculos').forEach(d => vinculos[d.id] = d.data);
  try { const rep = poderRepararUniones(actores, vinculos); if (rep) Logger.log('Mapa de poder · ' + rep + ' vínculos de actores unidos pasaron al actor que quedó'); } catch (e) { Logger.log('No se pudieron reparar las uniones · ' + e.message); }
  const tocadosA = {}, tocadosV = {};
  let leidas = 0, nuevos = 0, error = '';
  for (let i = 0; i < notas.length; i += PODER_LOTE) {
    if (Date.now() - t0 > 4.4 * 60e3) break;
    const lote = notas.slice(i, i + PODER_LOTE);
    let r;
    try { r = poderExtraer(lote, actores); } catch (e) { error = e.message.slice(0, 200); break; }
    r.forEach(x => {
      const n = lote[x.i]; if (!n) return;
      const fuente = { fecha: n.fecha, medio: n.medio || '', titulo: String(n.titulo || '').slice(0, 160), url: String(n.url || '').slice(0, 600) };
      const enNota = {};
      (x.actores || []).forEach(a => {
        const id = poderResolver(actores, a.nombre);
        if (!id) return;
        let ac = actores[id];
        if (!ac) {
          ac = actores[id] = { nombre: String(a.nombre).trim().slice(0, 90), tipo: PODER_TIPOS.indexOf(a.tipo) >= 0 ? a.tipo : 'persona', cargo: poderTxt(a.cargo, 120), organizacion: poderTxt(a.organizacion, 120),
            barrio: '', estado: 'detectado', origen: 'robot', relaciones: {}, notas: '', menciones: 0, fuentes: [], ultimaVez: '' };
          tocadosA[id] = 'nuevo'; nuevos++;
        } else if (!tocadosA[id]) tocadosA[id] = 'viejo';
        if (ac.estado === 'descartado') return;
        if (!ac.cargo && a.cargo) { ac.cargo = poderTxt(a.cargo, 120); ac._cargo = true; }
        if (!ac.organizacion && a.organizacion) { ac.organizacion = poderTxt(a.organizacion, 120); ac._org = true; }
        if (enNota[id]) return;
        enNota[id] = String(a.nombre);
        if ((ac.fuentes || []).some(f => f.url && f.url === fuente.url)) return;
        ac.menciones = (ac.menciones || 0) + 1;
        ac.fuentes = (ac.fuentes || []).concat(fuente).slice(-12);
        if (!ac.ultimaVez || fuente.fecha > ac.ultimaVez) ac.ultimaVez = fuente.fecha;
      });
      (x.vinculos || []).forEach(v => {
        const tipo = v.tipo === 'conflicto' ? 'conflicto' : v.tipo === 'alianza' ? 'alianza' : '';
        const a = poderResolver(actores, v.a), b = poderResolver(actores, v.b);
        if (!tipo || !a || !b || a === b || !enNota[a] || !enNota[b]) return;
        const id = poderIdVinc(a, b, tipo), par = [a, b].sort();
        let vv = vinculos[id];
        if (!vv) { vv = vinculos[id] = { a: par[0], b: par[1], tipo: tipo, motivo: poderTxt(v.motivo, 160), estado: 'sugerido', origen: 'robot', cuenta: 0, fuentes: [], ultimaVez: '' }; tocadosV[id] = 'nuevo'; }
        else if (!tocadosV[id]) tocadosV[id] = 'viejo';
        if ((vv.fuentes || []).some(f => f.url === fuente.url)) return;
        vv.cuenta = (vv.cuenta || 0) + 1;
        vv.fuentes = (vv.fuentes || []).concat({ fecha: fuente.fecha, url: fuente.url, titulo: fuente.titulo }).slice(-6);
        if (!vv.ultimaVez || fuente.fecha > vv.ultimaVez) vv.ultimaVez = fuente.fecha;
      });
    });
    mdpActualizar(lote.map(n => ({ id: n._id, campos: { poderVisto: true } })));
    leidas += lote.length;
    if (i + PODER_LOTE < notas.length) Utilities.sleep(PAUSA_GEMINI_MS);
  }
  poderGuardar(actores, tocadosA, 'actores', a => {
    const campos = ['menciones', 'fuentes', 'ultimaVez'];
    if (a._cargo) campos.push('cargo');
    if (a._org) campos.push('organizacion');
    return campos;
  });
  poderGuardar(vinculos, tocadosV, 'vinculos', () => ['cuenta', 'fuentes', 'ultimaVez']);
  const estado = { at: Date.now(), notas: leidas, nuevos: nuevos, pendientes: notas.length - leidas, error: error };
  try { fsSet('config/mapaPoder', estado); } catch (e) { }
  Logger.log('Mapa de poder · ' + leidas + ' notas leídas · ' + nuevos + ' actores nuevos para revisar · ' + (notas.length - leidas) + ' notas pendientes' + (error ? ' · ' + error : ''));
  if (notas.length - leidas > 0 && !error) Logger.log('Quedaron notas sin leer. Ejecutá sembrarPoder otra vez y sigue desde ahí.');
}

/** Busca el actor por nombre. Respeta las uniones y descartes que hizo el equipo. */
function poderResolver(actores, nombre) {
  const s = poderSlug(nombre);
  if (!s || s.length < 3) return '';
  let id = 'ac-' + s, vueltas = 0;
  while (actores[id] && actores[id].estado === 'fusionado' && actores[id].en && vueltas++ < 5) id = actores[id].en;
  return id;
}
/**
 * Cuando el equipo une dos actores repetidos, los vínculos del que se descarta
 * pasan al que queda. Si ya existía el mismo vínculo, suma notas y conserva la
 * decisión del equipo (confirmado gana, después descartado). Cambia los objetos
 * en memoria y los guarda en Firestore. Devuelve cuántos vínculos movió.
 */
function poderRepararUniones(actores, vinculos) {
  const fuera = id => actores[id] && actores[id].estado === 'fusionado' && actores[id].en;
  const resolver = id => { let v = 0; while (fuera(id) && v++ < 5) id = actores[id].en; return id; };
  const base = FS.replace('https://firestore.googleapis.com/v1/', '') + '/vinculos/';
  const writes = []; let n = 0;
  Object.keys(vinculos).forEach(id => {
    const v = vinculos[id];
    if (!v || !v.a || !v.b || v.estado === 'fusionado') return;
    const A = resolver(v.a), B = resolver(v.b);
    if (A === v.a && B === v.b) return;
    let en = '';
    if (A !== B) {
      const nid = poderIdVinc(A, B, v.tipo), par = [A, B].sort(), t = vinculos[nid];
      let nx;
      if (t && t.estado !== 'fusionado') {
        const urls = (t.fuentes || []).map(f => f.url);
        const est = [t.estado, v.estado].indexOf('confirmado') >= 0 ? 'confirmado' : [t.estado, v.estado].indexOf('descartado') >= 0 ? 'descartado' : 'sugerido';
        nx = Object.assign({}, t, { cuenta: (t.cuenta || 0) + (v.cuenta || 0), fuentes: (t.fuentes || []).concat((v.fuentes || []).filter(f => urls.indexOf(f.url) < 0)).slice(-6),
          ultimaVez: [t.ultimaVez || '', v.ultimaVez || ''].sort().pop(), motivo: t.motivo || v.motivo || '', estado: est });
      } else nx = Object.assign({}, v, { a: par[0], b: par[1] });
      delete nx.en; nx.at = Date.now();
      vinculos[nid] = nx; en = nid;
      writes.push({ update: { name: base + nid, fields: toFs(nx).mapValue.fields } });
    }
    vinculos[id] = Object.assign({}, v, { estado: 'fusionado', en: en });
    writes.push({ update: { name: base + id, fields: toFs({ estado: 'fusionado', en: en }).mapValue.fields }, updateMask: { fieldPaths: ['estado', 'en'] } });
    n++;
  });
  for (let i = 0; i < writes.length; i += 400) fetchFs('POST', FS.replace('/documents', '/documents:batchWrite'), { writes: writes.slice(i, i + 400) });
  return n;
}
function poderTxt(v, n) { return String(v || '').replace(/:/g, ',').replace(/\s+/g, ' ').trim().slice(0, n); }

function poderExtraer(lote, actores) {
  const conocidos = Object.keys(actores).filter(id => actores[id].estado === 'aprobado' || actores[id].estado === 'detectado')
    .sort((a, b) => (actores[b].menciones || 0) - (actores[a].menciones || 0)).slice(0, 350).map(id => actores[id].nombre);
  const notas = lote.map((n, i) => ({ i: i, medio: n.medio, titulo: n.titulo, resumen: String(n.resumen || '').slice(0, 900), actores: n.actores || '' }));
  const prompt =
    'Sos analista político de Creativa Política, consultora de Mar del Plata (partido de General Pueyrredon). Estás armando un mapa de poder de la ciudad.\n' +
    'De cada nota sacá los actores locales que aparecen con nombre propio. Pueden ser personas (concejales, funcionarios municipales, legisladores bonaerenses de la sección, dirigentes partidarios, sindicalistas, empresarios, curas, referentes barriales o de clubes) ' +
    'u organizaciones (bloques del Concejo, partidos, gremios, cámaras empresarias, empresas, clubes, sociedades de fomento, iglesias, organizaciones sociales, juzgados o fiscalías). ' +
    'No incluyas periodistas, medios de comunicación, ni figuras nacionales que no actúen en la ciudad. No inventes nombres que la nota no dice.\n' +
    'Para cada actor devolvé nombre (nombre y apellido completos si es persona, nombre completo si es institución), tipo (uno de ' + PODER_TIPOS.join(', ') + '), ' +
    'cargo (breve, vacío si la nota no lo dice) y organizacion (bloque, partido o institución a la que pertenece, vacío si no se sabe).\n' +
    'Si el actor ya está en la lista de conocidos, escribí su nombre exactamente como figura ahí.\n' +
    'También devolvé vinculos entre actores de la misma nota, solo cuando la nota lo muestre claramente. Cada vínculo tiene a y b (los nombres tal como los devolviste), ' +
    'tipo (conflicto si se enfrentan, se critican o se disputan algo, alianza si acuerdan, presentan algo juntos o se apoyan) y motivo (una frase corta).\n' +
    'Devolvé solo JSON con la forma {"notas":[{"i":0,"actores":[{"nombre":"","tipo":"","cargo":"","organizacion":""}],"vinculos":[{"a":"","b":"","tipo":"","motivo":""}]}]}.\n\n' +
    'Conocidos\n' + JSON.stringify(conocidos) + '\n\nNotas\n' + JSON.stringify(notas);
  const r = gemini(prompt, true);
  const lista = Array.isArray(r) ? r : (r && Array.isArray(r.notas) ? r.notas : null);
  if (!lista) throw new Error('Gemini devolvió una respuesta que no se pudo leer');
  return lista.filter(x => x && typeof x.i === 'number');
}

/** Escribe actores y vínculos. Los nuevos se crean completos, en los que ya existían solo cambia lo que maneja el robot. */
function poderGuardar(todos, tocados, col, camposViejo) {
  const base = FS.replace('https://firestore.googleapis.com/v1/', '') + '/' + col + '/';
  const writes = Object.keys(tocados).map(id => {
    const d = Object.assign({}, todos[id]); delete d._cargo; delete d._org;
    if (tocados[id] === 'nuevo') return { update: { name: base + id, fields: toFs(Object.assign(d, { at: Date.now() })).mapValue.fields }, currentDocument: { exists: false } };
    if (d.estado === 'descartado' || d.estado === 'fusionado') return null;
    const campos = camposViejo(todos[id]), parcial = {};
    campos.forEach(k => parcial[k] = d[k]);
    return { update: { name: base + id, fields: toFs(parcial).mapValue.fields }, updateMask: { fieldPaths: campos }, currentDocument: { exists: true } };
  }).filter(Boolean);
  for (let i = 0; i < writes.length; i += 400) fetchFs('POST', FS.replace('/documents', '/documents:batchWrite'), { writes: writes.slice(i, i + 400) });
}
