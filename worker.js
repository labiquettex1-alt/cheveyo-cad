// Cheveyo CAD : relais Cloudflare Worker vers l'API Tripo
// Secrets à créer dans Cloudflare (Settings > Variables and Secrets) :
//   TRIPO_KEY   : ta clé API Tripo (commence par tsk_)
//   APP_CODE    : un code d'accès de ton choix, à recopier dans l'app
// Variable (texte simple, facultative) :
//   ALLOWED_ORIGINS : adresses autorisées, séparées par des virgules
//                     (par défaut : https://labiquettex1-alt.github.io)

// Tripo a deux plateformes : internationale (.ai, en USD) et chinoise (.com, en CNY).
// Le relais essaie la première, puis l'autre si la clé y est refusée.
const BASES = ['https://openapi.tripo3d.ai/v3', 'https://openapi.tripo3d.com/v3'];
let good = 0;
async function tripo(path, init = {}) {
  let last;
  for (let i = 0; i < BASES.length; i++) {
    const k = (good + i) % BASES.length;
    const r = await fetch(BASES[k] + path, init);
    if (r.status !== 401 && r.status !== 403) { good = k; return r; }
    last = r;
  }
  return last;
}
const MODEL = 'v3.1-20260211';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || 'https://labiquettex1-alt.github.io').split(',').map(s => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Code, X-Name',
      'Access-Control-Expose-Headers': 'X-Name',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!allowed.includes(origin)) return json({ error: 'origine_refusee' }, 403);
    if (!env.TRIPO_KEY || !env.APP_CODE) return json({ error: 'worker_non_configure' }, 500);
    if (request.headers.get('X-App-Code') !== env.APP_CODE) return json({ error: 'code_invalide' }, 401);

    const auth = { Authorization: `Bearer ${env.TRIPO_KEY}` };
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const pass = async r => new Response(await r.text(), { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });

    // Mes modèles : stockage des projets dans Cloudflare KV (liaison « PROJETS »)
    const pm = path.match(/^\/projects(?:\/([\w-]{4,40}))?$/);
    if (pm) {
      if (!env.PROJETS) return json({ error: 'stockage_non_configure' }, 500);
      const id = pm[1];
      if (request.method === 'GET' && !id) {
        const out = []; let cursor;
        do { const l = await env.PROJETS.list({ prefix: 'p:', cursor }); for (const k of l.keys) out.push({ id: k.name.slice(2), ...(k.metadata || {}) }); cursor = l.list_complete ? null : l.cursor; } while (cursor);
        return json({ code: 0, projects: out });
      }
      if (request.method === 'GET' && id) {
        const r = await env.PROJETS.getWithMetadata('p:' + id, { type: 'arrayBuffer' });
        if (!r.value) return json({ error: 'introuvable' }, 404);
        return new Response(r.value, { status: 200, headers: { ...cors, 'Content-Type': 'application/octet-stream', 'X-Name': encodeURIComponent(r.metadata?.name || '') } });
      }
      if (request.method === 'PUT' && id) {
        const buf = await request.arrayBuffer();
        if (buf.byteLength > 25 * 1024 * 1024 - 1024) return json({ error: 'trop_gros' }, 413);
        let name = 'Modèle'; try { name = decodeURIComponent(request.headers.get('X-Name') || '').slice(0, 80) || name; } catch (e) { }
        await env.PROJETS.put('p:' + id, buf, { metadata: { name, t: Date.now(), size: buf.byteLength } });
        return json({ code: 0 });
      }
      if (request.method === 'DELETE' && id) { await env.PROJETS.delete('p:' + id); return json({ code: 0 }); }
      return json({ error: 'route_inconnue' }, 404);
    }

    try {
      // Solde du compte Tripo
      if (request.method === 'GET' && path === '/balance') {
        return pass(await tripo('/account/balance', { headers: auth }));
      }

      // Envoi d'une photo (multipart, champ "file", JPEG ou PNG, 20 Mo max)
      if (request.method === 'POST' && path === '/upload') {
        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file === 'string') return json({ error: 'fichier_manquant' }, 400);
        if (!/^image\/(jpeg|png)$/.test(file.type)) return json({ error: 'type_refuse' }, 400);
        if (file.size > 20 * 1024 * 1024) return json({ error: 'fichier_trop_gros' }, 400);
        const out = new FormData();
        out.append('file', file, file.name || 'photo.jpg');
        return pass(await tripo('/files', { method: 'POST', headers: auth, body: out }));
      }

      // Génération : photo ou texte. Options limitées pour garder le coût sous contrôle.
      if (request.method === 'POST' && (path === '/image-to-model' || path === '/text-to-model')) {
        const b = await request.json();
        const body = {
          model: MODEL,
          texture: false,
          pbr: false,
          geometry_quality: b.detailed ? 'detailed' : 'standard'
        };
        if (path === '/image-to-model') {
          if (typeof b.input !== 'string' || !b.input) return json({ error: 'image_manquante' }, 400);
          body.input = b.input;
        } else {
          const prompt = String(b.prompt || '').slice(0, 1024);
          if (!prompt) return json({ error: 'description_manquante' }, 400);
          body.prompt = prompt;
        }
        return pass(await tripo(`/generation${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      }

      // Suivi d'une tâche
      let m = path.match(/^\/tasks\/([\w-]+)$/);
      if (request.method === 'GET' && m) {
        return pass(await tripo(`/tasks/${m[1]}`, { headers: auth }));
      }

      // Lien direct du modèle (l'app le télécharge elle-même si possible)
      const lm = path.match(/^\/link\/([\w-]+)$/);
      if (request.method === 'GET' && lm) {
        const t = await (await tripo(`/tasks/${lm[1]}`, { headers: auth })).json();
        const o = t?.data?.output || {};
        const pick = v => typeof v === 'string' ? v : (v && typeof v.url === 'string' ? v.url : '');
        const link = pick(o.model_url) || pick(o.model) || pick(o.base_model_url) || pick(o.base_model) || pick(o.pbr_model_url) || pick(o.pbr_model)
          || Object.values(o).map(pick).find(u => /\.glb(\?|$)/i.test(u)) || '';
        if (t?.data?.status !== 'success' || !link) return json({ error: 'modele_pas_pret' }, 409);
        return json({ code: 0, url: link });
      }

      // Téléchargement du modèle GLB d'une tâche terminée
      m = path.match(/^\/model\/([\w-]+)$/);
      if (request.method === 'GET' && m) {
        const t = await (await tripo(`/tasks/${m[1]}`, { headers: auth })).json();
        const o = t?.data?.output || {};
        const pick = v => typeof v === 'string' ? v : (v && typeof v.url === 'string' ? v.url : '');
        const link = pick(o.model_url) || pick(o.model) || pick(o.base_model_url) || pick(o.base_model) || pick(o.pbr_model_url) || pick(o.pbr_model)
          || Object.values(o).map(pick).find(u => /\.glb(\?|$)/i.test(u)) || '';
        if (t?.data?.status !== 'success' || !link) return json({ error: 'modele_pas_pret' }, 409);
        const f = await fetch(link);
        if (!f.ok) return json({ error: 'telechargement_impossible' }, 502);
        return new Response(f.body, { status: 200, headers: { ...cors, 'Content-Type': 'model/gltf-binary' } });
      }

      return json({ error: 'route_inconnue' }, 404);
    } catch (e) {
      return json({ error: 'erreur_relais', detail: String(e).slice(0, 200) }, 502);
    }
  }
};
