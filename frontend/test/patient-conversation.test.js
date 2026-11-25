import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('pharmacists can search active patients and open a private conversation', async () => {
  const view = await readFile(new URL('../src/views/PatientFollowUp.vue', import.meta.url), 'utf8');
  assert.match(view, /api\.get\('\/patients', \{ params: \{ q: query, status: 'ACTIVE' \} \}\)/);
  assert.match(view, /@click="startConversation\(patient\)"/);
  assert.match(view, /api\.get\(`\/patient-conversations\/\$\{patientId\}`\)/);
  assert.match(view, /Start a conversation/);
  assert.match(view, /Patients reply using the secure portal link/);
  assert.match(view, /Patient record/);
});

test('conversation view sends private messages and refreshes the active thread', async () => {
  const view = await readFile(new URL('../src/views/PatientFollowUp.vue', import.meta.url), 'utf8');
  assert.match(view, /api\.post\(`\/patient-conversations\/\$\{patientId\}\/messages`/);
  assert.match(view, /@submit\.prevent="sendMessage"/);
  assert.match(view, /@keydown="handleComposerKeydown"/);
  assert.match(view, /Shift\+Enter for a new line/);
  assert.match(view, /aria-live="polite"/);
  assert.match(view, /setInterval\(refreshConversations, 15000\)/);
});

test('patient portal provides the same private reply flow with incoming and outgoing bubbles', async () => {
  const view = await readFile(new URL('../src/views/PatientPortal.vue', import.meta.url), 'utf8');
  assert.match(view, /api\.post\(`\/patient-portal\/\$\{token\}\/conversation\/messages`/);
  assert.match(view, /:class="\{ outgoing: message\.sender_kind === 'PATIENT' \}"/);
  assert.match(view, /Read by pharmacy/);
  assert.match(view, /@submit\.prevent="sendMessage"/);
  assert.match(view, /role="log"/);
});

test('patient can upload a profile picture and submit an explicit medicine-taking status', async () => {
  const view = await readFile(new URL('../src/views/PatientPortal.vue', import.meta.url), 'utf8');
  assert.match(view, /api\.post\(`\/patient-portal\/\$\{token\}\/avatar`, formData\)/);
  assert.match(view, /api\.delete\(`\/patient-portal\/\$\{token\}\/avatar`\)/);
  assert.match(view, /Choose profile picture/);
  assert.match(view, /state\.is_taking === null \|\| state\.is_taking === undefined/);
  assert.match(view, /Please tell your pharmacist whether you are taking this medicine/);
});

test('pharmacist view shows patient and staff photos plus reported medicine-taking status', async () => {
  const view = await readFile(new URL('../src/views/PatientFollowUp.vue', import.meta.url), 'utf8');
  assert.match(view, /patientAvatarUrl\(detail\.patient\.id\)/);
  assert.match(view, /userAvatarUrl\(message\.sender_user_id\)/);
  assert.match(view, /report\.is_taking === true \? 'Yes' : report\.is_taking === false \? 'No'/);
});

test('shared app layout removes vertical auto-centering while keeping the topbar', async () => {
  const layout = await readFile(new URL('../src/components/AppLayout.vue', import.meta.url), 'utf8');
  assert.match(layout, /\.main \{[^}]*margin: 0 auto;/);
  assert.match(layout, /class="topbar"/);
  assert.match(layout, /aria-label="Notifications"/);
});
