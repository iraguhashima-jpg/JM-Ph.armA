import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { socialLinks } from '../src/social-links.js';

const expectedLinks = {
  YouTube: 'https://www.youtube.com/channel/UCR1-ojIHlzxeuo78UEqTfRg',
  LinkedIn: 'https://www.linkedin.com/in/mediflow-pharmacy-b099073ba/',
  Instagram: 'https://www.instagram.com/n.cyubahero/',
  X: 'https://www.x.com/JM_pharma/'
};

test('social link data contains only the supplied official destinations', () => {
  assert.deepEqual(
    Object.fromEntries(socialLinks.map(({ name, href }) => [name, href])),
    expectedLinks
  );
  assert.deepEqual(
    socialLinks.map(({ icon }) => icon),
    ['youtube', 'linkedin', 'instagram', 'x']
  );
});

test('footer renders every social destination as a safely labelled external link', async () => {
  const landing = await readFile(new URL('../src/views/Landing.vue', import.meta.url), 'utf8');
  assert.match(landing, /v-for="social in socialLinks"/);
  assert.match(landing, /:href="social\.href"/);
  assert.match(landing, /target="_blank"/);
  assert.match(landing, /rel="noopener noreferrer"/);
  assert.match(landing, /:aria-label="social\.ariaLabel"/);
  assert.match(landing, /class="social-link"/);
  assert.match(landing, /social\.icon === 'youtube'/);
  assert.match(landing, /social\.icon === 'linkedin'/);
  assert.match(landing, /social\.icon === 'instagram'/);
  assert.match(landing, /social-link:focus-visible/);
  assert.match(landing, /@media \(max-width: 650px\)/);
});
