/**
 * Deposit the current published data snapshot to Zenodo and mint a DOI.
 *
 *   node scripts/dev/zenodo-deposit.mjs                  # FIRST deposit only (fresh concept)
 *   node scripts/dev/zenodo-deposit.mjs --new-version    # quarterly: new version under the
 *                                                        # existing concept DOI (the only
 *                                                        # correct flow after v1)
 *   add --dry to either: upload + metadata, do NOT publish
 *   add --notes <file> to record what changed since the previous version (public)
 *
 * Requires ZENODO_TOKEN in the environment or .env (never committed). Publishing is PERMANENT.
 * Zenodo edge quirks (seen 2026-12): Node's default User-Agent gets a 403 "unusual traffic" page,
 * so every request carries a descriptive User-Agent. On 2026-12-18 every upload over ~1 MB got an
 * nginx 500 (Zenodo-side; chunked and multipart uploads did not help) — if so, retry later.
 * Re-running is safe: an existing unpublished new-version draft is reused, never duplicated.
 * The zenodo-deposit workflow runs this on GitHub Actions (repo secret ZENODO_TOKEN).
 * Concept DOI 10.5281/zenodo.22087749 always resolves to the latest version.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';

// Token: the environment first (GitHub Actions secret), else the local .env (never committed).
const env = existsSync('.env')
  ? Object.fromEntries(
      readFileSync('.env', 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
    )
  : {};
const TOKEN = process.env.ZENODO_TOKEN || env.ZENODO_TOKEN;
if (!TOKEN) throw new Error('ZENODO_TOKEN missing (environment or .env)');
const API = 'https://zenodo.org/api';
// Zenodo's edge firewall answers Node's default User-Agent with a 403 "unusual traffic"
// page (seen 2026-12); a descriptive User-Agent is required on every request.
const auth = {
  Authorization: `Bearer ${TOKEN}`,
  'User-Agent': 'WhereTheyWent-archiver/1.0 (+https://wheretheywent.lakkev.com)',
};
const dry = process.argv.includes('--dry');
const newVersion = process.argv.includes('--new-version');
/** --notes <file>: public "changes since the previous version" text for this deposit. */
const notesArg = process.argv.indexOf('--notes');
const notes = notesArg > 0 ? readFileSync(process.argv[notesArg + 1], 'utf8').trim() : '';
/** v1 deposition — every later version MUST branch off this concept, never a fresh deposition. */
const BASE_DEPOSITION = 22087750;

const manifest = JSON.parse(readFileSync('public/data/v1/manifest.json', 'utf8'));
const sources = JSON.parse(readFileSync('public/data/v1/sources.json', 'utf8'));
const snap = manifest.snapshot_id;
const asOf = sources.unhcr_population?.data_as_of ?? '';

// bundle: the published annual data tree (live/* excluded — preliminary, replaced daily)
const tarName = `wheretheywent-data-${snap}.tar.gz`;
console.log('bundling', tarName, '…');
execSync(`tar --exclude=live -czf "${tarName}" -C public data/v1`, {
  shell: process.platform === 'win32' ? 'bash.exe' : '/bin/bash',
  stdio: 'inherit',
});
const bytes = statSync(tarName).size;
console.log('bundle size:', (bytes / 1e6).toFixed(1), 'MB');

async function api(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    ...opts,
    headers: { ...auth, 'Content-Type': 'application/json', ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = null; }
  if (!res.ok) {
    // Non-JSON 403s are Zenodo's network firewall ("unusual traffic"), not a token problem.
    const detail = body ? JSON.stringify(body) : `non-JSON: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`;
    throw new Error(`${path} → ${res.status}: ${detail.slice(0, 400)}`);
  }
  return body ?? {};
}

let dep;
if (newVersion) {
  // Zenodo "new version" flow: draft inherits the old files — drop them, then upload ours.
  // An unpublished draft from an earlier (failed) run is reused rather than duplicated.
  const base = await api(`/deposit/depositions/${BASE_DEPOSITION}`);
  const drafts = await api('/deposit/depositions?status=draft&size=100');
  const existing = drafts.find((d) => String(d.conceptrecid) === String(base.conceptrecid) && !d.submitted);
  let draftId;
  if (existing) {
    draftId = existing.id;
    console.log('reusing unpublished draft:', draftId);
  } else {
    const nv = await api(`/deposit/depositions/${BASE_DEPOSITION}/actions/newversion`, {
      method: 'POST',
    });
    draftId = nv.links.latest_draft.split('/').pop();
  }
  dep = await api(`/deposit/depositions/${draftId}`);
  console.log('new-version draft:', dep.id, '(concept of', BASE_DEPOSITION + ')');
  for (const f of dep.files ?? []) {
    await api(`/deposit/depositions/${dep.id}/files/${f.id}`, { method: 'DELETE' });
    console.log('dropped inherited file:', f.filename);
  }
} else {
  dep = await api('/deposit/depositions', { method: 'POST', body: '{}' });
  console.log('deposition created:', dep.id);
}

// upload via the files bucket (Content-Length PUT, the path proven in 2026-08)
const bucket = dep.links.bucket;
const put = await fetch(`${bucket}/${tarName}`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/octet-stream' },
  body: readFileSync(tarName),
});
if (!put.ok) {
  const t = (await put.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  throw new Error(
    `upload → ${put.status}: ${t.slice(0, 200)}` +
      (put.status === 500 ? ' — Zenodo-side; the unpublished draft is kept and reused on re-run' : ''),
  );
}
console.log('uploaded.');

const metadata = {
  metadata: {
    title: `Where They Went — global forced-displacement dataset (snapshot ${snap})`,
    upload_type: 'dataset',
    publication_date: new Date().toISOString().slice(0, 10),
    description:
      `<p>Complete published data tree of <a href="https://wheretheywent.lakkev.com">Where They Went</a>, ` +
      `a citable static platform republishing UNHCR Refugee Population Statistics Database, IDMC and UN WPP figures ` +
      `verbatim with content-addressed snapshots. Snapshot <code>${snap}</code>, data as of ${asOf}. ` +
      `"Not reported" values are preserved as null, never zero. Includes per-country JSON, columnar stock files, ` +
      `bilateral flow matrices (2015+), bulk CSVs with embedded provenance, metric definitions with translations ` +
      `in seven languages, and machine-readable source/licensing metadata (sources.json, datapackage.json). ` +
      `Methodology: <a href="https://wheretheywent.lakkev.com/methodology">wheretheywent.lakkev.com/methodology</a>.</p>` +
      `<p>Component licences: UNHCR CC BY 4.0 · IDMC CC BY-IGO · UN WPP CC BY 3.0 IGO · Natural Earth public domain.</p>`,
    creators: [{ name: 'Lakkev' }],
    license: 'cc-by-4.0',
    keywords: [
      'refugees',
      'forced displacement',
      'asylum',
      'internally displaced persons',
      'statelessness',
      'UNHCR',
      'IDMC',
    ],
    version: snap,
    ...(notes ? { notes } : {}),
    related_identifiers: [
      { relation: 'isSupplementTo', identifier: 'https://wheretheywent.lakkev.com' },
      { relation: 'isSupplementTo', identifier: 'https://github.com/Lakkev/wheretheywent' },
      { relation: 'isDerivedFrom', identifier: 'https://www.unhcr.org/refugee-statistics/' },
      { relation: 'isDerivedFrom', identifier: 'https://www.internal-displacement.org/database/' },
    ],
  },
};
await api(`/deposit/depositions/${dep.id}`, { method: 'PUT', body: JSON.stringify(metadata) });
console.log('metadata set.');

if (dry) {
  console.log('DRY RUN — not published. Draft:', dep.links.html);
} else {
  const pub = await api(`/deposit/depositions/${dep.id}/actions/publish`, { method: 'POST' });
  console.log('PUBLISHED');
  console.log('DOI:', pub.doi);
  console.log('Concept DOI (cite this for "latest version"):', pub.conceptdoi);
  console.log('Record:', pub.links.record_html ?? pub.links.html);
}
