// Servicio de diagramas (historia #55): recibe el fuente mermaid y devuelve el PNG.
//
// Vive en su propio contenedor para que Chromium no engorde la imagen del server. Sólo
// escucha en la red interna del compose. Dibuja con el bundle de mermaid dentro de un
// Chromium del sistema manejado con puppeteer-core (#127: antes era mermaid-cli, que
// sumaba ~500 MB de dependencias que no se usan).
//
//   POST /render   body: texto mermaid (máx. 100 KB)  →  200 image/png | 422 | 413 | 504
//   GET  /health   →  200 { ok: true }
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const PORT = Number(process.env.PORT ?? 3100);
const MAX_BYTES = 100 * 1024;
const TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS ?? 15000);
// Ancho útil de la página de un Google Doc. El import de Drive pone la imagen a su tamaño en
// píxeles, así que se dibuja a ese ancho y a escala 1: a escala 2 sale el doble y se sale.
const WIDTH_PX = Number(process.env.RENDER_WIDTH_PX ?? 624);
// El bundle UMD de mermaid: se inyecta en la página, no se pide por red.
const MERMAID_JS = process.env.MERMAID_JS ?? new URL('./mermaid.min.js', import.meta.url).pathname;
// Un render por vez: el contenedor tiene memoria acotada.
let queue = Promise.resolve();
// Chromium queda abierto entre renders (arrancarlo cuesta ~1 s) pero ocupa ~150 MB: se
// cierra después de este tiempo sin pedidos, que en una máquina chica la memoria importa.
const IDLE_MS = Number(process.env.BROWSER_IDLE_MS ?? 60000);
let idleTimer;

/**
 * Un Chromium para todos los renders; si se cae o se cuelga, se relanza en el próximo.
 * `browserP` resuelve a `{ b, home }`: `home` es el HOME y perfil temporal de ese Chromium,
 * que se borra cuando el Chromium termina (#174: antes quedaba un `chromium-*` en /tmp por
 * cada relanzamiento, y /tmp es un tmpfs en memoria).
 */
let browserP = null;
function browser() {
  if (browserP) return browserP;
  const p = (async () => {
    // HOME y perfil en el temporal: el contenedor es read-only.
    const home = await mkdtemp(join(tmpdir(), 'chromium-'));
    let b;
    try {
      b = await puppeteer.launch({
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
        userDataDir: join(home, 'profile'),
        env: { ...process.env, HOME: home },
        // Sin red: un diagrama no tiene por qué pedir nada afuera.
        // Sin GPU: dibuja por software y no carga los drivers de mesa (la imagen no los trae).
        args: ['--no-sandbox', '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND'],
      });
    } catch (err) {
      await removeHome(home);
      throw err;
    }
    const entry = { b, home };
    b.on('disconnected', () => {
      // Sólo si sigue siendo el vigente: el disconnected de un Chromium que ya se cerró (por
      // inactividad o timeout) puede llegar con otro lanzándose, y anularlo dejaría ese
      // otro huérfano, abierto y sin que nadie lo cierre.
      if (browserP === p) browserP = null;
      void dispose(entry);
    });
    return entry;
  })();
  browserP = p;
  p.catch(() => {
    if (browserP === p) browserP = null;
  });
  return p;
}

function removeHome(home) {
  return rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

/**
 * Termina el Chromium de `entry` y borra su perfil. Idempotente: lo llaman el cierre y el
 * disconnected, y la segunda llamada espera a la primera. El perfil se borra después de que
 * el proceso terminó, así no escribe en él mientras se borra.
 */
function dispose(entry) {
  entry.disposing ??= (async () => {
    const proc = entry.b.process();
    const exited =
      !proc || proc.exitCode !== null || proc.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => proc.once('exit', resolve));
    let giveUp;
    await Promise.race([entry.b.close().catch(() => {}), new Promise((r) => (giveUp = setTimeout(r, 5000)))]);
    clearTimeout(giveUp);
    // Si close no lo terminó (colgado, o se cortó la conexión con el proceso vivo), se mata.
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await exited;
    await removeHome(entry.home);
  })();
  return entry.disposing;
}

async function draw(source) {
  const page = await (await browser()).b.newPage();
  try {
    await page.setViewport({ width: WIDTH_PX, height: 600, deviceScaleFactor: 1 });
    await page.setContent('<!doctype html><html><body style="background:white"><div id="container"></div></body></html>');
    await page.addScriptTag({ path: MERMAID_JS });
    const error = await page.$eval(
      '#container',
      async (container, definition) => {
        try {
          // eslint-disable-next-line no-undef
          mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
          // eslint-disable-next-line no-undef
          const { svg } = await mermaid.render('diagram', definition, container);
          container.innerHTML = svg;
          container.querySelector('svg').style.backgroundColor = 'white';
          return null;
        } catch (e) {
          return String(e?.message ?? e).slice(0, 500);
        }
      },
      source,
    );
    if (error) throw Object.assign(new Error(error), { timeout: false });
    // Recorte al tamaño del svg, como hacía mmdc (con el margen default del body: un
    // diagrama ancho sale de WIDTH_PX - 16, igual que antes).
    const clip = await page.$eval('#container svg', (svg) => {
      const r = svg.getBoundingClientRect();
      return { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) };
    });
    await page.setViewport({ width: Math.max(WIDTH_PX, clip.x + clip.width), height: clip.y + clip.height, deviceScaleFactor: 1 });
    return Buffer.from(await page.screenshot({ clip, type: 'png' }));
  } finally {
    await page.close().catch(() => {});
  }
}

function closeBrowser() {
  const p = browserP;
  browserP = null;
  return p?.then(dispose).catch(() => {});
}

async function render(source) {
  clearTimeout(idleTimer);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), TIMEOUT_MS);
  });
  try {
    return await Promise.race([draw(source), timeout]);
  } catch (err) {
    // Un Chromium colgado no sirve para el próximo: se cierra y se relanza.
    if (err.timeout) await closeBrowser();
    throw err;
  } finally {
    clearTimeout(timer);
    idleTimer = setTimeout(closeBrowser, IDLE_MS);
  }
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (req.method !== 'POST' || req.url !== '/render') {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BYTES) {
      res.writeHead(413).end('diagrama demasiado grande');
      return;
    }
    chunks.push(chunk);
  }
  const job = queue.then(() => render(Buffer.concat(chunks).toString('utf8')));
  queue = job.catch(() => {});
  try {
    const png = await job;
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  } catch (err) {
    res.writeHead(err.timeout ? 504 : 422, { 'content-type': 'text/plain' }).end(err.message);
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(JSON.stringify({ evt: 'diagrams.listening', port: PORT })));
process.on('SIGTERM', () => {
  clearTimeout(idleTimer);
  // Espera a que Chromium termine y su perfil se borre antes de salir.
  Promise.resolve(closeBrowser()).finally(() => server.close(() => process.exit(0)));
});
