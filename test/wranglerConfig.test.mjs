import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';

const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const config = JSON.parse(
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n'),
);

describe('Struisbaai deployment isolation', () => {
  test('the default Worker is bound to the Struisbaai production domain', () => {
    assert.equal(config.name, 'struisbaai-sda-website');
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.equal(config.vars.GALLERY_WRITES_PAUSED, 'off');
    assert.deepEqual(config.routes, [{ pattern: 'sdastruisbaai.co.za', custom_domain: true }]);
    assert.ok(!('send_email' in config));
    assert.deepEqual(config.r2_buckets, [
      { binding: 'CMS', bucket_name: 'struisbaai-cms' },
      { binding: 'SUBMISSIONS', bucket_name: 'sda-struisbaai' },
    ]);
    assert.deepEqual(config.images, { binding: 'IMAGES' });
    assert.deepEqual(config.secrets.required, ['BREVO_API_KEY', 'CONTACT_EMAIL_TO', 'CONTACT_EMAIL_FROM']);
    assert.equal(config.vars.BOARD_MAIL, 'on');
    assert.equal(config.vars.MAIL_SEND_FROM, 'welkom@sdastruisbaai.co.za');
    assert.equal(config.vars.BOARD_SEND_AS, '');
    // Board identities live in deploy config: a deploy from config replaces
    // every binding, so leaving them empty wipes the dashboard's addresses.
    assert.equal(config.vars.BOARD_ALLOWED_EMAILS, 'rainiersvn1@gmail.com');
    assert.equal(config.vars.BOARD_ADMIN_EMAILS, 'rainiersvn1@gmail.com');
    assert.equal(config.vars.BOARD_ADMIN_ONLY_EMAILS, 'rainiersvn1@gmail.com');
  });

  test('devtest uses a dedicated Struisbaai CMS bucket and no mail binding', () => {
    const devtest = config.env.devtest;
    assert.ok(!('GALLERY_WRITES_PAUSED' in devtest.vars));
    assert.equal(devtest.name, 'struisbaai-sda-website-devtest');
    assert.ok(devtest.routes.some((r) => r.pattern === 'struisbaai-sda.cloudkid.link' && r.custom_domain));
    assert.ok(!('send_email' in devtest));
    assert.deepEqual(devtest.r2_buckets, [{ binding: 'CMS', bucket_name: 'struisbaai-cms-devtest' }]);
    assert.deepEqual(devtest.images, { binding: 'IMAGES' });
    assert.deepEqual(devtest.secrets.required, ['BREVO_API_KEY', 'CONTACT_EMAIL_TO', 'CONTACT_EMAIL_FROM']);
    assert.equal(devtest.vars.BOARD_MAIL, 'off');
    assert.ok(!('MAIL_SEND_FROM' in devtest.vars));
    assert.ok(!('BOARD_ALLOWED_EMAILS' in devtest.vars));
  });

  test('the Worker owns every path and leaves fallback headshots on static assets', () => {
    assert.equal(config.assets.run_worker_first[0], '/*');
    assert.ok(config.assets.run_worker_first.includes('!/images/hod/fallback/*'));
  });

  test('both Workers define BASE_URL for the React render', () => {
    for (const block of [config, config.env.devtest]) {
      assert.deepEqual(JSON.parse(block.define['import.meta.env']), { BASE_URL: '/' });
    }
  });
});
