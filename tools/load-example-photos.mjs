// Adds the openly licensed example photographs in gather/examples/photos.json to their entries on a running site.
// Each photo is fetched from Wikimedia Commons (1920 px for the entry, 960 px for the collection tile) and uploaded
// with its author, licence and source page. Needs the admin token, because only an admin can attach a credit.
//   node tools/load-example-photos.mjs <site url> [list.json] [--go]   (without --go it only lists what it would do)
// The token is read from UPLOAD_TOKEN, or from .env.deploy.
import fs from 'node:fs';

const [site, go] = [process.argv[2], process.argv.includes('--go')];
if (!site) { console.error('usage: node tools/load-example-photos.mjs <site url> [--go]'); process.exit(1); }
const token = process.env.UPLOAD_TOKEN || (fs.existsSync('.env.deploy') && fs.readFileSync('.env.deploy', 'utf8').match(/^UPLOAD_TOKEN=["']?([^"'\r\n]+)/m)?.[1]);
if (!token) { console.error('No UPLOAD_TOKEN.'); process.exit(1); }
const UA = { 'user-agent': 'MemoryEnvelopesDemo/1.0 (example photo loader)' };
const list = process.argv.find((a) => a.endsWith('.json')) || 'gather/examples/photos.json'; // another list can be named
const { photos } = JSON.parse(fs.readFileSync(list, 'utf8'));
const envelopes = await (await fetch(`${site}/api/gather/envelopes`)).json();

// Commons gives the file page, and a resized copy at any width.
const titles = [...new Set(photos.map((p) => `File:${p.commons}`))];
const info = new Map();
for (let i = 0; i < titles.length; i += 20) {
  const q = new URLSearchParams({ action: 'query', prop: 'imageinfo', iiprop: 'url|size', format: 'json', titles: titles.slice(i, i + 20).join('|') });
  const d = await (await fetch(`https://commons.wikimedia.org/w/api.php?${q}`, { headers: UA })).json();
  for (const p of Object.values(d.query.pages)) info.set(p.title, p.imageinfo?.[0]);
}
// Commons serves resized copies only at standard widths (960 and 1920 work; 800 does not), and never larger than the original.
const sized = (ii, w) => {
  const url = ii.url.split('?')[0];
  if (ii.width <= w) return url;
  const name = url.split('/').pop();
  return `${url.replace('/wikipedia/commons/', '/wikipedia/commons/thumb/')}/${w}px-${name}`;
};
const bytes = async (url) => {
  // Commons rate-limits bursts, so wait a little before each fetch and back off longer after a refusal.
  for (let i = 0; i < 6; i++) {
    await new Promise((ok) => setTimeout(ok, i ? 10000 * i : 2000));
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) }).catch(() => null);
    if (r?.ok) return Buffer.from(await r.arrayBuffer());
  }
  throw new Error(`could not fetch ${url}`);
};

const held = new Set(); // entries whose earlier photo failed: their later photos wait, so the first photo stays the tile
for (const p of photos) {
  const env = envelopes.find((e) => e.name === p.envelope), ii = info.get(`File:${p.commons.replace(/_/g, ' ')}`);
  if (!env || !ii) { console.log('SKIP', p.commons, !env ? '(no such entry)' : '(not on Commons)'); continue; }
  if (held.has(env.id)) { console.log('LATER', p.commons, '(an earlier photo of this entry failed)'); continue; }
  const name = `${p.commons.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_').slice(0, 80)}.jpg`;
  const has = (await (await fetch(`${site}/api/gather/envelope?id=${env.id}`)).json()).forms?.some((x) => x.name === name);
  if (has) { console.log('already there', p.commons); continue; } // safe to run again
  if (!go) { console.log('would add', p.commons, '->', env.name); continue; }
  let full, small;
  try { full = await bytes(sized(ii, 1920)); small = await bytes(sized(ii, 960)); }
  catch (err) { console.log('FAIL', p.commons, err.message, '- run again later'); held.add(env.id); continue; }
  const q = new URLSearchParams({ envelope: env.id, kind: 'photo', name, caption: p.caption, date: p.date, by: p.author, audience: 'public',
    credit: p.author, license: p.license, licenseUrl: p.licenseUrl || '', sourceUrl: ii.descriptionurl });
  const r = await fetch(`${site}/api/gather/upload?${q}`, { method: 'PUT', headers: { 'content-type': 'image/jpeg', 'x-upload-token': token }, body: full });
  const form = await r.json();
  if (!r.ok) { console.log('FAIL', p.commons, form.error); continue; }
  const t = await fetch(`${site}/api/gather/tile/${form.file}`, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: small });
  console.log('added', p.commons, '->', env.name, `(${full.length} bytes, tile ${t.status})`, form.credit ? 'credited' : 'NO CREDIT');
}
