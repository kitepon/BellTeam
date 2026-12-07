#!/usr/bin/env node
// Glossary-driven .resx translation. Reads the ja neutral Strings.resx, writes Strings.<locale>.resx next to it for every locale in config/i18n-locales.json.
//   node scripts/i18n/translate.mjs <path/to/Strings.resx> [--locales de,fr] [--batch 120] [--jobs 6] [--model <id>]
// The translator is "codex exec" (override with I18N_TRANSLATE_CMD, a shell command that reads the prompt on stdin and prints the reply).
// Per batch the reply must be a JSON object key -> text; keys, placeholder arity ({0}..), URLs and glossary proper nouns are validated, bad batches are retried.
// Existing entries in a satellite file are kept (resumable); delete the file to redo a locale.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const src = resolve(args.find(a => !a.startsWith('--') && a.endsWith('.resx')) ?? '');
const batchSize = +opt('batch', 120), jobs = +opt('jobs', 6), model = opt('model', '');
const cfg = JSON.parse(readFileSync(join(root, 'config/i18n-locales.json'), 'utf8'));
const want = opt('locales', null)?.split(',');
const locales = cfg.locales.filter(l => l.id !== cfg.sourceLocale && (!want || want.includes(l.id)));
const glossary = readFileSync(join(root, 'docs/i18n-glossary.md'), 'utf8');

const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const entryRe = /<data name="([^"]+)" xml:space="preserve"><value>([\s\S]*?)<\/value>(?:<comment>([\s\S]*?)<\/comment>)?<\/data>/g;
const parse = xml => [...xml.matchAll(entryRe)].map(m => ({ key: m[1], ja: unesc(m[2]), comment: unesc(m[3] ?? '') }));
const tokens = s => [...s.matchAll(/\{\d+(?:[:,][^}]*)?\}|https?:\/\/[\w./:%?&=#~+-]+/g)].map(m => m[0]).sort().join('\u0001');

const entries = parse(readFileSync(src, 'utf8'));
const header = readFileSync(src, 'utf8').split('<data ')[0].replace(/<!--[\s\S]*?-->/, m => m.includes('Japanese source') ? '<!-- Satellite catalog: machine translation of the ja source by scripts/i18n/translate.mjs under docs/i18n-glossary.md. Edit the ja source, then regenerate. -->' : m);

const run = (prompt) => new Promise((ok, ng) => {
  const cmd = process.env.I18N_TRANSLATE_CMD ?? 'f=$(mktemp); codex exec --skip-git-repo-check --ephemeral -s read-only ' + (model ? '-m ' + model + ' ' : '') + '-o "$f" - >/dev/null 2>&1; r=$?; cat "$f"; rm -f "$f"; exit $r';
  const p = spawn('bash', ['-lc', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
  p.on('close', c => c === 0 ? ok(out) : ng(new Error('translator exit ' + c + ': ' + err.slice(0, 300))));
  p.stdin.end(prompt);
});

const rules = glossary.split('## 3.')[0];
async function translateBatch(loc, batch) {
  const items = Object.fromEntries(batch.map(e => [e.key, { ja: e.ja, slot: e.comment }]));
  const prompt = rules + '\n\nTranslate the Japanese UI strings below into ' + loc.name + ' (locale ' + loc.id + ').\n' +
    'Rules: follow the glossary above strictly. Keep every {0}-style placeholder, URL, and proper noun exactly. Keep the translation about as short as the Japanese (buttons, tabs and badges have fixed widths: see "ja chars" in slot); prefer concise natural wording. ' +
    'Do not translate AI or user conversation content, protocol strings or identifiers. Keep leading/trailing spaces and line breaks of the source.\n' +
    'Reply with ONLY one JSON object mapping each key to its translated string, no prose, no code fence.\n\n' + JSON.stringify(items);
  for (let t = 0; t < 4; t++) {
    try {
      const raw = (await run(prompt)).trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/g, '');
      const obj = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
      const bad = batch.filter(e => typeof obj[e.key] !== 'string' || !obj[e.key].length || tokens(obj[e.key]) !== tokens(e.ja));
      if (bad.length === 0) return obj;
      if (t === 3 || bad.length < batch.length / 2) { // keep the good ones, retry only the bad ones
        const good = Object.fromEntries(batch.filter(e => !bad.includes(e)).map(e => [e.key, obj[e.key]]));
        if (t === 3) throw new Error('placeholder/key mismatch: ' + bad.slice(0, 3).map(e => e.key).join(','));
        return { ...good, ...(await translateBatch(loc, bad)) };
      }
    } catch (e) { if (t === 3) throw e; }
  }
}

async function doLocale(loc) {
  const out = src.replace(/Strings\.resx$/, 'Strings.' + loc.dotnet + '.resx');
  const have = existsSync(out) ? new Map(parse(readFileSync(out, 'utf8')).map(e => [e.key, e.ja])) : new Map();
  const todo = entries.filter(e => !have.has(e.key));
  for (let i = 0; i < todo.length; i += batchSize) {
    const got = await translateBatch(loc, todo.slice(i, i + batchSize));
    for (const e of todo.slice(i, i + batchSize)) have.set(e.key, got[e.key]);
    save(out, have);
  }
  save(out, have);
  console.log(loc.id + ' ok (' + entries.length + ')');
}
function save(out, have) {
  const body = entries.filter(e => have.has(e.key)).map(e => '  <data name="' + e.key + '" xml:space="preserve"><value>' + esc(have.get(e.key)) + '</value></data>').join('\n');
  writeFileSync(out, header + body + '\n</root>\n');
}

const queue = [...locales]; const failed = [];
await Promise.all(Array.from({ length: jobs }, async () => { for (let l; (l = queue.shift());) { try { await doLocale(l); } catch (e) { failed.push(l.id); console.error(l.id + ' FAILED ' + e.message); } } }));
if (failed.length) { console.error('failed locales: ' + failed.join(',')); process.exit(1); }
