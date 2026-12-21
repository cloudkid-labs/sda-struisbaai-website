import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [runner, shellDist = 'dist'] = process.argv.slice(2);
const { checkBuild } = await import(pathToFileURL(runner));
const config = JSON.parse(await readFile('.github/template-release-shadow.json', 'utf8'));
const comparison = await mkdtemp(join(tmpdir(), 'sda-release-shadow-'));
function headers(contents) {
  const rules = [];
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\S/.test(raw)) { rules.push({ route: line, headers: [] }); continue; }
    const separator = line.indexOf(':');
    assert.ok(separator > 0, 'invalid header rule: ' + line);
    const name = line.slice(0, separator).toLowerCase();
    let value = line.slice(separator + 1).trim();
    if (name === 'content-security-policy') {
      const csp = value.split(';').map(directive => directive.trim().split(/\s+/));
      assert.equal(new Set(csp.map(([d]) => d)).size, csp.length, 'CSP directive repeated');
      value = csp.map(([directive, ...sources]) => [directive, [...new Set(sources)].sort()]).sort(([a], [b]) => a.localeCompare(b));
    }
    rules.at(-1).headers.push([name, value]);
  }
  return rules;
}
async function copyHtml(dir) {
  for (const entry of await readdir(join(shellDist, dir), { withFileTypes: true })) {
    const name = join(dir, entry.name);
    if (entry.isDirectory()) await copyHtml(name);
    else if (entry.isFile() && name.endsWith('.html')) {
      const destination = join(comparison, name);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, await readFile(join(shellDist, name)));
    }
  }
}

try {
  let markerCount = 0;
  const source = (await readFile('public/_headers', 'utf8')).replace(/^[ \t]+# CSP-PLACEHOLDER[^\r\n]*/gm, () => {
    markerCount++;
    return '  # CSP-PLACEHOLDER';
  });
  assert.equal(markerCount, 1);
  await copyHtml('');
  await writeFile(join(comparison, '_headers'), source);
  const count = await checkBuild(comparison, config.csp);
  const existing = headers(await readFile(join(shellDist, '_headers'), 'utf8'));
  const proposed = headers(await readFile(join(comparison, '_headers'), 'utf8'));
  const oldGlobal = existing.find(rule => rule.route === '/*');
  const robots = oldGlobal.headers.filter(([name]) => name === 'x-robots-tag');
  assert.deepEqual(robots, [['x-robots-tag', 'noindex, nofollow']], 'devtest must stay noindex');
  oldGlobal.headers = oldGlobal.headers.filter(([name]) => name !== 'x-robots-tag');
  for (const artifact of ['sitemap.xml', 'llms.txt']) await assert.rejects(access(join(shellDist, artifact)), { code: 'ENOENT' });
  assert.deepEqual(proposed, existing, 'Legacy and Template headers differ after normalizing CSP source ordering');
  console.log('Equivalent header rules, with ' + count + ' inline hashes; legacy devtest noindex and crawler-file removal unchanged.');
} finally {
  await rm(comparison, { recursive: true, force: true });
}
