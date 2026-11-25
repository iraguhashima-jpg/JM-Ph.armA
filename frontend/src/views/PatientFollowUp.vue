<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import api from '../api';
import AppLayout from '../components/AppLayout.vue';

const conversations = ref([]);
const selectedPatientId = ref(null);
const detail = ref(null);
const draft = ref('');
const patientSearch = ref('');
const patientResults = ref([]);
const conversationSearch = ref('');
const reportFilter = ref('ALL');
const loading = ref(false);
const searchingPatients = ref(false);
const sending = ref(false);
const error = ref('');
const notice = ref('');
const thread = ref(null);
let poller = null;
let patientSearchTimer = null;

const filteredConversations = computed(() => {
  const query = conversationSearch.value.trim().toLocaleLowerCase();
  if (!query) return conversations.value;
  return conversations.value.filter((item) => item.patient_name.toLocaleLowerCase().includes(query));
});

async function loadConversations() {
  try {
    const r = await api.get('/patient-conversations');
    conversations.value = r.data.conversations;
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not load conversations.';
  }
}

async function fetchConversation(patientId) {
  const r = await api.get(`/patient-conversations/${patientId}`);
  return r.data;
}

async function scrollToLatest(force = false) {
  await nextTick();
  if (!thread.value) return;
  const distanceFromBottom = thread.value.scrollHeight - thread.value.scrollTop - thread.value.clientHeight;
  if (force || distanceFromBottom < 120) thread.value.scrollTop = thread.value.scrollHeight;
}

async function openConversation(patientId) {
  selectedPatientId.value = patientId;
  detail.value = null;
  loading.value = true;
  error.value = '';
  try {
    const result = await fetchConversation(patientId);
    if (selectedPatientId.value !== patientId) return;
    detail.value = result;
    await loadConversations();
    await scrollToLatest(true);
  } catch (e) {
    if (selectedPatientId.value === patientId) {
      error.value = e.response?.data?.error || 'Could not open conversation.';
    }
  } finally {
    if (selectedPatientId.value === patientId) loading.value = false;
  }
}

function queuePatientSearch() {
  clearTimeout(patientSearchTimer);
  const query = patientSearch.value.trim();
  patientResults.value = [];
  if (query.length < 2) {
    searchingPatients.value = false;
    return;
  }
  patientSearchTimer = setTimeout(() => searchPatients(query), 250);
}

async function searchPatients(query = patientSearch.value.trim()) {
  if (query.length < 2) return;
  searchingPatients.value = true;
  error.value = '';
  try {
    const r = await api.get('/patients', { params: { q: query, status: 'ACTIVE' } });
    if (patientSearch.value.trim() === query) patientResults.value = r.data;
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not search patients.';
  } finally {
    searchingPatients.value = false;
  }
}

async function startConversation(patient) {
  patientSearch.value = '';
  patientResults.value = [];
  await openConversation(patient.id);
}

async function refreshActiveConversation() {
  const patientId = selectedPatientId.value;
  if (!patientId || !detail.value) return;
  const result = await fetchConversation(patientId);
  if (selectedPatientId.value !== patientId) return;
  detail.value = result;
  await scrollToLatest();
}

async function refreshConversations() {
  await loadConversations();
  try {
    await refreshActiveConversation();
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not refresh the conversation.';
  }
}

async function sendMessage() {
  const body = draft.value.trim();
  const patientId = selectedPatientId.value;
  if (!body || !patientId || sending.value) return;
  sending.value = true;
  error.value = '';
  try {
    const r = await api.post(`/patient-conversations/${patientId}/messages`, { body });
    if (selectedPatientId.value === patientId && detail.value) {
      detail.value.messages.push(r.data.message);
      draft.value = '';
      await scrollToLatest(true);
    }
    await loadConversations();
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not send message.';
  } finally {
    sending.value = false;
  }
}

function handleComposerKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
}

function visibleReports() {
  if (!detail.value) return [];
  const reports = [
    ...detail.value.adherenceReports.map((report) => ({ ...report, reportType: 'ADHERENCE' })),
    ...detail.value.sideEffectReports.map((report) => ({ ...report, reportType: 'EFFECT' }))
  ];
  if (reportFilter.value === 'ALL') return reports;
  if (reportFilter.value === 'ATTENTION') return reports.filter((report) => report.requires_attention);
  if (reportFilter.value === 'REVIEWED') {
    return reports.filter((report) => report.follow_up_status === 'REVIEWED' || report.status === 'RESOLVED');
  }
  return reports.filter((report) => report.follow_up_status === 'NEW' || report.status === 'NEW');
}

async function recordAction(report) {
  const action = prompt('Record the pharmacist follow-up action:');
  if (!action?.trim()) return;
  const requiresAttention = confirm('Does this report require further attention?');
  try {
    if (report.reportType === 'ADHERENCE') {
      await api.patch(`/adherence-reports/${report.id}`, {
        follow_up_status: requiresAttention ? 'FOLLOW_UP' : 'REVIEWED',
        requires_attention: requiresAttention,
        follow_up_action: action.trim()
      });
    } else {
      await api.post(`/patient-feedback/${report.id}/follow-up`, {
        action: action.trim(),
        requires_attention: requiresAttention,
        follow_up_status: requiresAttention ? 'FOLLOW_UP' : 'REVIEWED'
      });
    }
    notice.value = 'Follow-up action recorded.';
    await openConversation(selectedPatientId.value);
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not record follow-up.';
  }
}

function messageTime(value) {
  return new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function avatarUrl(path) {
  const base = import.meta.env.VITE_API_BASE?.trim().replace(/\/$/, '') || '/api';
  return `${base}${path}`;
}

function patientAvatarUrl(patientId) {
  return avatarUrl(`/patients/${patientId}/avatar`);
}

function userAvatarUrl(userId) {
  return avatarUrl(`/users/${userId}/avatar`);
}

onMounted(async () => {
  await loadConversations();
  poller = setInterval(refreshConversations, 15000);
});

onBeforeUnmount(() => {
  if (poller) clearInterval(poller);
  clearTimeout(patientSearchTimer);
});
</script>

<template>
  <AppLayout>
    <template #title>Patient conversations</template>
    <div v-if="notice" class="notice" role="status">{{ notice }}</div>
    <div v-if="error" class="notice error-notice" role="alert">{{ error }}</div>

    <div class="conversation-layout">
      <aside class="conversation-sidebar" aria-label="Patient conversations">
        <div class="sidebar-heading">
          <div>
            <h2>Messages</h2>
            <p>Private patient conversations</p>
          </div>
          <span class="conversation-count">{{ conversations.length }}</span>
        </div>

        <label class="search-box">
          <span class="sr-only">Search conversations</span>
          <span aria-hidden="true">⌕</span>
          <input v-model="conversationSearch" type="search" placeholder="Search conversations">
        </label>

        <div class="start-chat">
          <label for="patient-search">Start a conversation</label>
          <input id="patient-search" v-model="patientSearch" type="search"
            placeholder="Find a patient by name or phone" @input="queuePatientSearch">
          <p class="portal-hint">Patients reply using the secure portal link shared by their pharmacy.</p>
          <p v-if="patientSearch.trim().length < 2" class="search-hint">Search active patients to message them.</p>
          <p v-else-if="searchingPatients" class="search-hint">Searching…</p>
          <p v-else-if="!patientResults.length" class="search-hint">No matching active patients.</p>
          <button v-for="patient in patientResults" :key="patient.id" class="patient-result"
            @click="startConversation(patient)">
            <span class="avatar">
              <img v-if="patient.avatar_path" :src="patientAvatarUrl(patient.id)" alt="">
              <span v-else>{{ patient.full_name.slice(0, 1).toLocaleUpperCase() }}</span>
            </span>
            <span class="patient-result-copy"><strong>{{ patient.full_name }}</strong><small>{{ patient.phone || 'Patient' }}</small></span>
            <span class="start-label">{{ selectedPatientId === patient.id ? 'Open' : 'Message' }}</span>
          </button>
        </div>

        <div class="list-heading">Recent conversations</div>
        <div class="conversation-list">
          <button v-for="item in filteredConversations" :key="item.id" class="conversation-item"
            :class="{ active: selectedPatientId === item.patient_id }"
            :aria-current="selectedPatientId === item.patient_id ? 'true' : undefined"
            @click="openConversation(item.patient_id)">
            <span class="avatar">
              <img v-if="item.patient_avatar_path" :src="patientAvatarUrl(item.patient_id)" alt="">
              <span v-else>{{ item.patient_name.slice(0, 1).toLocaleUpperCase() }}</span>
            </span>
            <span class="conversation-copy">
              <span class="conversation-topline">
                <strong>{{ item.patient_name }}</strong>
                <time v-if="item.last_message_at">{{ messageTime(item.last_message_at) }}</time>
              </span>
              <span class="conversation-preview">
                {{ item.last_message ? `${item.last_sender === 'STAFF' ? 'You: ' : ''}${item.last_message}` : 'Start a conversation' }}
              </span>
            </span>
            <span v-if="item.unread_count" class="unread-count" :aria-label="`${item.unread_count} unread messages`">
              {{ item.unread_count }}
            </span>
          </button>
          <div v-if="!filteredConversations.length" class="empty-list">
            {{ conversationSearch ? 'No conversations match that search.' : 'No conversations yet. Search for a patient above to start one.' }}
          </div>
        </div>
      </aside>

      <main class="conversation-main">
        <section class="chat-panel" aria-label="Conversation">
          <div v-if="loading" class="chat-empty">Opening conversation…</div>
          <template v-else-if="detail">
            <header class="chat-header">
              <span class="avatar large">
                <img v-if="detail.patient.avatar_path" :src="patientAvatarUrl(detail.patient.id)" alt="">
                <span v-else>{{ detail.patient.full_name.slice(0, 1).toLocaleUpperCase() }}</span>
              </span>
              <div>
                <h2>{{ detail.patient.full_name }}</h2>
                <p>Private conversation · {{ detail.messages.length ? 'Messages are saved securely' : 'Start the conversation' }}</p>
              </div>
              <router-link class="patient-record-link"
                :to="{ name: 'patient', params: { id: selectedPatientId } }">Patient record</router-link>
            </header>

            <div ref="thread" class="chat-thread" role="log" aria-label="Conversation messages" aria-live="polite">
              <div class="thread-date">Private patient conversation</div>
              <div v-if="!detail.messages.length" class="chat-empty first-message">
                <span class="empty-chat-icon" aria-hidden="true">✉</span>
                <strong>No messages yet</strong>
                <span>Send a private message to begin talking with {{ detail.patient.full_name }}.</span>
              </div>
              <div v-for="message in detail.messages" :key="message.id" class="message-entry"
                :class="{ outgoing: message.sender_kind === 'STAFF' }">
                <span class="message-avatar">
                  <img v-if="message.sender_kind === 'STAFF' && message.sender_avatar_path && message.sender_user_id"
                    :src="userAvatarUrl(message.sender_user_id)" alt="">
                  <img v-else-if="message.sender_kind === 'PATIENT' && detail.patient.avatar_path"
                    :src="patientAvatarUrl(detail.patient.id)" alt="">
                  <span v-else>
                    {{ (message.sender_kind === 'STAFF' ? message.sender_name : detail.patient.full_name)?.slice(0, 1).toLocaleUpperCase() }}
                  </span>
                </span>
                <article class="message-row">
                  <strong class="message-author">{{ message.sender_kind === 'STAFF' ? (message.sender_name || 'Pharmacy team') : detail.patient.full_name }}</strong>
                  <p>{{ message.body }}</p>
                  <footer>
                    <time :datetime="message.created_at">{{ messageTime(message.created_at) }}</time>
                    <span v-if="message.sender_kind === 'STAFF'" class="message-status">
                      {{ message.read_at ? 'Seen' : 'Sent' }}
                    </span>
                  </footer>
                </article>
              </div>
            </div>

            <form class="composer" @submit.prevent="sendMessage">
              <label class="sr-only" for="message-draft">Write a private message</label>
              <textarea id="message-draft" v-model="draft" rows="1" maxlength="4000"
                placeholder="Write a message…" @keydown="handleComposerKeydown"></textarea>
              <button type="submit" class="send-button" :disabled="!draft.trim() || sending"
                :aria-label="sending ? 'Sending message' : 'Send message'">
                {{ sending ? 'Sending…' : 'Send' }}
              </button>
              <span class="composer-hint">Enter to send · Shift+Enter for a new line</span>
            </form>
          </template>
          <div v-else class="chat-empty welcome-empty">
            <span class="empty-chat-icon" aria-hidden="true">✉</span>
            <strong>Choose a conversation</strong>
            <span>Select a patient from your recent conversations or search above to start a new one.</span>
          </div>
        </section>

        <section v-if="detail" class="reports-panel">
          <div class="report-toolbar">
            <div><h3>Medication follow-up</h3><p>Review reports for this patient</p></div>
            <select v-model="reportFilter" aria-label="Filter reports">
              <option value="ALL">All reports</option>
              <option value="NEW">Not reviewed</option>
              <option value="ATTENTION">Needs attention</option>
              <option value="REVIEWED">Reviewed</option>
            </select>
          </div>
          <div v-if="!visibleReports().length" class="empty-report">No matching medication reports.</div>
          <article v-for="report in visibleReports()" :key="report.reportType + '-' + report.id"
            class="report-row" :class="{ severe: report.severity === 'SEVERE' || report.requires_attention }">
            <div>
              <strong>{{ report.medicine_name }}</strong>
              <span>{{ report.reportType === 'ADHERENCE' ? report.status.replaceAll('_', ' ') : report.effect_status }}</span>
            </div>
            <p v-if="report.reportType === 'ADHERENCE'" class="reported-taking">
              Taking medicine: <strong>{{ report.is_taking === true ? 'Yes' : report.is_taking === false ? 'No' : 'Not reported' }}</strong>
              <span v-if="report.took_scheduled_dose !== null">
                · Scheduled dose taken: <strong>{{ report.took_scheduled_dose ? 'Yes' : 'No' }}</strong>
              </span>
            </p>
            <p v-if="report.reportType === 'EFFECT'">{{ report.description || report.additional_comments || 'No description provided.' }}</p>
            <p v-else>{{ report.missed_dose_reason || report.comments || 'Adherence report submitted.' }}</p>
            <time>{{ new Date(report.submitted_at).toLocaleString() }}</time>
            <button class="secondary" @click="recordAction(report)">Record follow-up</button>
          </article>
        </section>
      </main>
    </div>
  </AppLayout>
</template>

<style scoped>
.conversation-layout { display:grid; grid-template-columns:minmax(280px,340px) minmax(0,1fr); gap:16px; margin-top:20px; align-items:start; }
.conversation-sidebar,.chat-panel,.reports-panel { background:#fff; border:1px solid #e3eaed; border-radius:14px; overflow:hidden; }
.conversation-sidebar { min-height:620px; display:flex; flex-direction:column; }
.sidebar-heading { display:flex; align-items:center; justify-content:space-between; padding:19px 18px 14px; }
.sidebar-heading h2,.chat-header h2 { margin:0; color:#17384b; font-size:17px; }
.sidebar-heading p,.chat-header p,.report-toolbar p { margin:4px 0 0; color:#748590; font-size:12px; }
.conversation-count { min-width:27px; height:27px; display:grid; place-items:center; border-radius:50%; background:#e8f4f1; color:#087b6b; font-size:11px; font-weight:800; }
.search-box { display:flex; align-items:center; gap:8px; margin:0 14px 14px; padding:0 11px; height:38px; border:1px solid #e2e9ec; border-radius:9px; color:#82919a; }
.search-box input,.start-chat input { width:100%; min-width:0; border:0; outline:0; background:transparent; color:#233e4d; font:inherit; font-size:12px; }
.start-chat { margin:0 14px 14px; padding:12px; background:#f7faf9; border:1px solid #e7efec; border-radius:11px; }
.start-chat>label { display:block; margin-bottom:8px; color:#284555; font-size:12px; font-weight:800; }
.start-chat>input { height:36px; padding:0 10px; background:#fff; border:1px solid #dfe8e6; border-radius:8px; }
.search-hint { margin:7px 0 0; color:#84939c; font-size:10px; }
.portal-hint { margin:8px 0 0; color:#71838e; font-size:10px; line-height:1.45; }
.patient-result { width:100%; display:flex; align-items:center; gap:9px; margin-top:8px; padding:8px; text-align:left; border:1px solid #e6eeeb; border-radius:9px; background:#fff; cursor:pointer; }
.patient-result:hover,.conversation-item:hover { background:#f5faf8; }
.patient-result-copy { display:grid; gap:3px; flex:1; min-width:0; }
.patient-result-copy strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#294554; font-size:11px; }
.patient-result-copy small { color:#81909a; font-size:10px; }
.start-label { color:#087b6b; font-size:10px; font-weight:800; }
.list-heading { padding:10px 17px; border-top:1px solid #edf1f2; color:#8a989f; font-size:10px; font-weight:800; letter-spacing:.07em; text-transform:uppercase; }
.conversation-list { flex:1; overflow:auto; }
.conversation-item { width:100%; min-height:72px; display:flex; align-items:center; gap:10px; padding:10px 13px; text-align:left; border:0; border-top:1px solid #f0f3f4; background:#fff; cursor:pointer; }
.conversation-item.active { background:#eff8f5; box-shadow:inset 3px 0 #078c78; }
.avatar { flex:0 0 auto; width:38px; height:38px; display:grid; place-items:center; border-radius:50%; background:#e6f3ef; color:#087b6b; font-size:14px; font-weight:800; }
.avatar.large { width:43px; height:43px; }
.avatar img,.message-avatar img { width:100%; height:100%; display:block; object-fit:cover; border-radius:50%; }
.conversation-copy { flex:1; min-width:0; }
.conversation-topline { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.conversation-topline strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#254352; font-size:12px; }
.conversation-topline time { flex:0 0 auto; color:#93a0a7; font-size:9px; }
.conversation-preview { display:block; margin-top:5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#788891; font-size:11px; }
.unread-count { min-width:19px; height:19px; display:grid; place-items:center; padding:0 4px; border-radius:10px; background:#078c78; color:#fff; font-size:10px; font-weight:800; }
.empty-list { padding:18px 16px; color:#87969e; font-size:11px; line-height:1.55; }
.conversation-main { display:grid; gap:14px; min-width:0; }
.chat-panel { min-height:620px; height:min(72vh,780px); display:grid; grid-template-rows:auto minmax(0,1fr) auto; }
.chat-header { display:flex; align-items:center; gap:12px; padding:13px 18px; border-bottom:1px solid #edf1f2; }
.patient-record-link { margin-left:auto; color:#087b6b; font-size:11px; font-weight:800; text-decoration:none; white-space:nowrap; }
.patient-record-link:hover { text-decoration:underline; }
.chat-header h2 { font-size:14px; }
.chat-header p { font-size:11px; }
.chat-thread { min-height:0; overflow:auto; display:flex; flex-direction:column; gap:8px; padding:18px clamp(14px,4vw,36px); background:#f5f8f7; }
.thread-date { align-self:center; margin:0 0 8px; padding:6px 10px; border-radius:14px; background:#fff; color:#7f8e95; font-size:10px; box-shadow:0 1px 3px #18384b0b; }
.message-entry { align-self:flex-start; display:flex; align-items:flex-end; gap:7px; max-width:min(88%,620px); }
.message-entry.outgoing { align-self:flex-end; flex-direction:row-reverse; }
.message-avatar { flex:0 0 auto; width:26px; height:26px; display:grid; place-items:center; overflow:hidden; border-radius:50%; background:#e6f3ef; color:#087b6b; font-size:10px; font-weight:800; }
.message-row { max-width:calc(100% - 33px); padding:9px 12px 7px; border:1px solid #e5ebed; border-radius:14px 14px 14px 4px; background:#fff; box-shadow:0 1px 2px #17384b0b; }
.message-entry.outgoing .message-row { border-color:#d3eae2; border-radius:14px 14px 4px 14px; background:#e6f5ef; }
.message-author { display:block; margin-bottom:4px; color:#536d78; font-size:10px; }
.message-row p { margin:0; color:#233e4d; font-size:13px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; }
.message-row footer { display:flex; justify-content:flex-end; align-items:center; gap:7px; margin-top:5px; color:#84929a; font-size:9px; }
.message-status { color:#07836c; font-weight:700; }
.chat-empty { display:flex; align-items:center; justify-content:center; flex-direction:column; gap:8px; padding:24px; color:#7d8d95; text-align:center; font-size:12px; }
.chat-empty strong { color:#31505e; font-size:14px; }
.chat-empty.first-message { flex:1; }
.empty-chat-icon { width:42px; height:42px; display:grid; place-items:center; margin-bottom:4px; border-radius:50%; background:#e8f4f1; color:#07836c; font-size:19px; }
.welcome-empty { min-height:500px; }
.composer { position:relative; display:flex; align-items:flex-end; gap:10px; padding:13px 16px 27px; border-top:1px solid #edf1f2; background:#fff; }
.composer textarea { flex:1; min-height:42px; max-height:130px; resize:vertical; padding:11px 13px; border:1px solid #dfe7ea; border-radius:11px; color:#233e4d; font:inherit; font-size:13px; outline:none; }
.composer textarea:focus,.start-chat>input:focus,.search-box:focus-within { border-color:#70b9a6; box-shadow:0 0 0 3px #078c7814; }
.send-button { min-width:72px; height:42px; border:0; border-radius:10px; background:#078c78; color:#fff; font:inherit; font-size:12px; font-weight:800; cursor:pointer; }
.send-button:hover:not(:disabled) { background:#067563; }
.send-button:disabled { background:#c7d7d4; cursor:not-allowed; }
.composer-hint { position:absolute; bottom:7px; left:18px; color:#93a0a7; font-size:9px; }
.reports-panel { padding:16px; }
.report-toolbar { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:10px; }
.report-toolbar h3 { margin:0; color:#17384b; font-size:14px; }
.report-toolbar p { font-size:11px; }
.report-toolbar select { max-width:170px; padding:8px; border:1px solid #dce5e9; border-radius:8px; background:#fff; color:#354a58; font:inherit; font-size:11px; }
.report-row { display:grid; grid-template-columns:1fr auto; gap:6px 12px; margin-top:8px; padding:12px; border:1px solid #e5ecef; border-left:3px solid #078c78; border-radius:8px; }
.report-row.severe { border-left-color:#c14956; background:#fffafb; }
.report-row strong,.report-row span { display:block; }
.report-row strong { color:#294554; font-size:12px; }
.report-row span,.report-row time { color:#71838e; font-size:10px; }
.report-row p { grid-column:1/-1; margin:2px 0; color:#526772; font-size:12px; }
.report-row .reported-taking { color:#415b67; font-size:11px; }
.report-row time { align-self:center; }
.secondary { padding:8px 11px; border:1px solid #dce5e9; border-radius:8px; background:#f5f8f9; color:#354a58; font-size:11px; font-weight:700; cursor:pointer; }
.empty-report { padding:18px; color:#82919a; text-align:center; font-size:12px; }
.notice { margin:12px 0; padding:10px 12px; border-radius:8px; background:#e4f7ef; color:#087762; font-size:12px; }
.error-notice { background:#ffebed; color:#b8404b; }
.sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
@media(max-width:900px) {
  .conversation-layout { grid-template-columns:1fr; }
  .conversation-sidebar { min-height:0; max-height:520px; }
  .conversation-list { max-height:220px; }
  .chat-panel { min-height:520px; height:68vh; }
}
@media(max-width:560px) {
  .chat-panel { min-height:480px; height:64vh; }
  .message-row { max-width:88%; }
  .composer { gap:7px; padding-left:10px; padding-right:10px; }
  .send-button { min-width:60px; }
  .report-toolbar { align-items:flex-start; flex-direction:column; }
}
</style>
