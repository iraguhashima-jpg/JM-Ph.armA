<script setup>
import { ref, computed, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { useRoute } from 'vue-router';
import api from '../api';

const route = useRoute();
const token = route.params.token;
const sectionOptions = [
  { id: 'overview', label: 'Overview' },
  { id: 'prescriptions', label: 'Prescriptions' },
  { id: 'messages', label: 'Messages' },
  { id: 'reports', label: 'Medication reports' },
  { id: 'notifications', label: 'Notifications' }
];
const activeSection = computed(() => sectionOptions.some((section) => section.id === route.params.section)
  ? route.params.section
  : 'overview');
const portalSections = computed(() => sectionOptions.map((section) => ({
  ...section,
  unread: section.id === 'notifications' ? unreadNotifications.value : 0
})));
const patient = ref(null);
const prescriptions = ref([]);
const feedbackHistory = ref([]);
const adherenceReports = ref([]);
const conversation = ref(null);
const messages = ref([]);
const notifications = ref([]);
const unreadNotifications = ref(0);
const conversationDraft = ref('');
const messageError = ref('');
const sendingMessage = ref(false);
const conversationThread = ref(null);
const avatarFile = ref(null);
const avatarPreview = ref('');
const avatarBusy = ref(false);
const avatarNotice = ref('');
const avatarError = ref('');
const avatarInput = ref(null);
const notificationPolling = ref(null);
const loading = ref(true);
const error = ref('');
const feedbackState = ref({});

const patientAvatarUrl = computed(() => patient.value?.avatar_path ? portalAvatarUrl() : '');
const latestStaffMessage = computed(() => [...messages.value].reverse()
  .find((message) => message.sender_kind === 'STAFF' && message.sender_user_id && message.sender_avatar_path));

function portalSectionTarget(section) {
  return section === 'overview'
    ? { name: 'patientPortal', params: { token } }
    : { name: 'patientPortal', params: { token, section } };
}

function portalAvatarUrl(userId = null) {
  const base = import.meta.env.VITE_API_BASE?.trim().replace(/\/$/, '') || '/api';
  const path = `/patient-portal/${encodeURIComponent(token)}/avatar`;
  return `${base}${userId ? `${path}/users/${userId}` : path}`;
}

async function load() {
  try {
    const [p, pr, history, adherence, conversationResult, patientNotifications] = await Promise.all([
      api.get(`/patient-portal/${token}`),
      api.get(`/patient-portal/${token}/prescriptions`),
      api.get(`/patient-portal/${token}/feedback`),
      api.get(`/patient-portal/${token}/adherence`),
      api.get(`/patient-portal/${token}/conversation`),
      api.get(`/patient-portal/${token}/notifications`)
    ]);
    patient.value = p.data.patient;
    prescriptions.value = pr.data.prescriptions;
    feedbackHistory.value = history.data.feedback;
    adherenceReports.value = adherence.data.reports;
    conversation.value = conversationResult.data.conversation;
    messages.value = conversationResult.data.messages;
    notifications.value = patientNotifications.data.notifications;
    unreadNotifications.value = patientNotifications.data.unreadCount;
    
    // Initialize feedback state
    prescriptions.value.forEach(pr => {
      pr.items.forEach(it => {
        feedbackState.value[it.id] = {
          is_taking: it.patient_is_taking,
          effect_status: it.patient_effect === true ? 'EXPERIENCED' : it.patient_effect === false ? 'NONE' : '',
          severity: 'NONE',
          occurred_after_taking: null,
          effect_ongoing: null,
          contacted_healthcare_professional: null,
          additional_comments: '',
          adherence_status: 'TAKING_AS_PRESCRIBED',
          took_scheduled_dose: null,
          missed_dose: null,
          missed_dose_reason: '',
          adherence_comments: '',
          description: it.patient_side_effects || '',
          occurred_at: '',
          submission_key: crypto.randomUUID(),
          error: '',
          saving: false,
          saved: false
        };
      });
    });
  } catch (e) {
    error.value = e.response?.data?.error || 'This link is invalid or has been revoked.';
  } finally {
    loading.value = false;
    if (!error.value) await scrollConversationToLatest(true);
  }
}

async function submitFeedback(itemId) {
  const state = feedbackState.value[itemId];
  state.error = '';
  if (!state.effect_status) {
    state.error = 'Choose whether you experienced an unwanted effect.';
    return;
  }
  if (state.effect_status === 'EXPERIENCED' && !state.description.trim()) {
    state.error = 'Describe the unwanted effect before submitting.';
    return;
  }
  state.saving = true;
  state.saved = false;
  try {
    await api.post(`/patient-portal/${token}/feedback`, {
      item_id: itemId,
      is_taking: state.is_taking,
      effect_status: state.effect_status,
      severity: state.severity,
      occurred_after_taking: state.occurred_after_taking,
      effect_ongoing: state.effect_ongoing,
      contacted_healthcare_professional: state.contacted_healthcare_professional,
      additional_comments: state.additional_comments,
      description: state.description,
      occurred_at: state.occurred_at ? new Date(state.occurred_at).toISOString() : null,
      submission_key: state.submission_key
    });
    state.saved = true;
    feedbackHistory.value = (await api.get(`/patient-portal/${token}/feedback`)).data.feedback;
    setTimeout(() => state.saved = false, 3000);
  } catch (e) {
    state.error = e.response?.data?.error || 'Could not save feedback. Check your connection and try again.';
  } finally {
    state.saving = false;
  }
}

async function submitAdherence(itemId) {
  const state = feedbackState.value[itemId];
  state.error = '';
  if (state.is_taking === null || state.is_taking === undefined) {
    state.error = 'Please tell your pharmacist whether you are taking this medicine.';
    return;
  }
  if (state.adherence_status === 'MISSED_DOSE' && !state.missed_dose_reason.trim()) {
    state.error = 'Provide a reason for the missed dose.';
    return;
  }
  state.saving = true;
  try {
    await api.post(`/patient-portal/${token}/adherence`, {
      item_id: itemId,
      status: state.adherence_status,
      is_taking: state.is_taking,
      took_scheduled_dose: state.took_scheduled_dose,
      missed_dose: state.missed_dose ?? state.adherence_status === 'MISSED_DOSE',
      missed_dose_reason: state.missed_dose_reason,
      comments: state.adherence_comments
    });
    adherenceReports.value = (await api.get(`/patient-portal/${token}/adherence`)).data.reports;
    state.saved = true;
  } catch (e) {
    state.error = e.response?.data?.error || 'Could not submit the adherence report.';
  } finally {
    state.saving = false;
  }
}

function pickAvatar(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  avatarError.value = '';
  avatarNotice.value = '';
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    avatarError.value = 'Choose a PNG, JPEG, or WebP image.';
    event.target.value = '';
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    avatarError.value = 'The image must be 2 MB or smaller.';
    event.target.value = '';
    return;
  }
  if (avatarPreview.value) URL.revokeObjectURL(avatarPreview.value);
  avatarFile.value = file;
  avatarPreview.value = URL.createObjectURL(file);
}

function chooseAvatar() {
  avatarInput.value?.click();
}

async function uploadAvatar() {
  if (!avatarFile.value || avatarBusy.value) return;
  avatarBusy.value = true;
  avatarError.value = '';
  avatarNotice.value = '';
  try {
    const formData = new FormData();
    formData.append('avatar', avatarFile.value);
    const response = await api.post(`/patient-portal/${token}/avatar`, formData);
    patient.value.avatar_path = response.data.avatar_path;
    avatarFile.value = null;
    if (avatarPreview.value) URL.revokeObjectURL(avatarPreview.value);
    avatarPreview.value = '';
    avatarNotice.value = 'Profile picture updated.';
  } catch (e) {
    avatarError.value = e.response?.data?.error || 'Could not upload profile picture.';
  } finally {
    avatarBusy.value = false;
  }
}

async function removeAvatar() {
  if (!confirm('Remove your profile picture?') || avatarBusy.value) return;
  avatarBusy.value = true;
  avatarError.value = '';
  avatarNotice.value = '';
  try {
    await api.delete(`/patient-portal/${token}/avatar`);
    patient.value.avatar_path = null;
    avatarNotice.value = 'Profile picture removed.';
  } catch (e) {
    avatarError.value = e.response?.data?.error || 'Could not remove profile picture.';
  } finally {
    avatarBusy.value = false;
  }
}

async function sendMessage() {
  messageError.value = '';
  if (!conversationDraft.value.trim()) {
    messageError.value = 'Type a message before sending.';
    return;
  }
  if (sendingMessage.value) return;
  sendingMessage.value = true;
  try {
    const r = await api.post(`/patient-portal/${token}/conversation/messages`, { body: conversationDraft.value.trim() });
    messages.value.push(r.data.message);
    conversationDraft.value = '';
    await scrollConversationToLatest(true);
  } catch (e) {
    messageError.value = e.response?.data?.error || 'Could not send the message.';
  } finally {
    sendingMessage.value = false;
  }
}

async function scrollConversationToLatest(force = false) {
  await nextTick();
  if (!conversationThread.value) return;
  const distanceFromBottom = conversationThread.value.scrollHeight -
    conversationThread.value.scrollTop - conversationThread.value.clientHeight;
  if (force || distanceFromBottom < 120) {
    conversationThread.value.scrollTop = conversationThread.value.scrollHeight;
  }
}

function handleMessageKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
}

async function refreshCommunication() {
  try {
    const [conversationResult, patientNotifications] = await Promise.all([
      api.get(`/patient-portal/${token}/conversation`),
      api.get(`/patient-portal/${token}/notifications`)
    ]);
    const distanceFromBottom = conversationThread.value
      ? conversationThread.value.scrollHeight - conversationThread.value.scrollTop - conversationThread.value.clientHeight
      : 0;
    messages.value = conversationResult.data.messages;
    notifications.value = patientNotifications.data.notifications;
    unreadNotifications.value = patientNotifications.data.unreadCount;
    if (distanceFromBottom < 120) await scrollConversationToLatest();
  } catch (e) {
    messageError.value = e.response?.data?.error || 'Could not refresh messages and notifications.';
  }
}

async function markNotificationRead(id) {
  await api.patch(`/patient-portal/${token}/notifications/${id}/read`);
  unreadNotifications.value = Math.max(0, unreadNotifications.value - 1);
  await refreshCommunication();
}

function feedbackChanged(itemId) {
  const state = feedbackState.value[itemId];
  state.submission_key = crypto.randomUUID();
  state.saved = false;
}

function statusLabel(value) {
  return ({ NEW: 'New', ACKNOWLEDGED: 'Acknowledged', FOLLOW_UP: 'Follow-up', RESOLVED: 'Resolved' })[value] || value;
}

function statusClass(s) {
  return s === 'DISPENSED' ? 'green' : s === 'CANCELLED' ? 'gray' : 'amber';
}

onMounted(async () => {
  await load();
  notificationPolling.value = setInterval(refreshCommunication, 15000);
});
onBeforeUnmount(() => {
  if (notificationPolling.value) clearInterval(notificationPolling.value);
  if (avatarPreview.value) URL.revokeObjectURL(avatarPreview.value);
});
</script>

<template>
  <div class="portal">
    <header class="portal-head">
      <div class="brand"><span class="brand-mark small">✚</span><div><strong>JM PHARMA</strong><small>PATIENT PORTAL</small></div></div>
    </header>
    <nav v-if="!loading && !error" class="portal-nav" aria-label="Patient portal sections">
      <router-link v-for="section in portalSections" :key="section.id" :to="portalSectionTarget(section.id)"
        class="portal-tab" :class="{ active: activeSection === section.id }"
        :aria-current="activeSection === section.id ? 'page' : undefined">
        {{ section.label }}
        <span v-if="section.unread" class="portal-tab-count">{{ section.unread }}</span>
      </router-link>
    </nav>
    <main class="portal-main">
      <div v-if="loading" class="empty">Loading…</div>
      <div v-else-if="error" class="error-card"><h2>Link not available</h2><p>{{ error }}</p></div>
      <template v-else>
        <section v-if="activeSection === 'overview'" class="welcome-card">
          <div class="welcome-profile">
            <div class="patient-profile-photo">
              <img v-if="avatarPreview || patientAvatarUrl" :src="avatarPreview || patientAvatarUrl" alt="Your profile picture">
              <span v-else>{{ patient.full_name.slice(0, 1).toLocaleUpperCase() }}</span>
            </div>
            <div class="welcome-copy">
              <h1>Hello, {{ patient.full_name.split(' ')[0] }}</h1>
              <p class="muted">This is your personal page from <strong>{{ patient.pharmacy_name }}</strong>. Below you can see your prescriptions and tell your pharmacist how you are doing.</p>
            </div>
          </div>
          <div class="patient-photo-actions">
            <input ref="avatarInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="pickAvatar">
            <button type="button" class="secondary small" :disabled="avatarBusy" @click="chooseAvatar">
              Choose profile picture
            </button>
            <button v-if="avatarPreview" type="button" class="primary small" :disabled="avatarBusy" @click="uploadAvatar">
              {{ avatarBusy ? 'Saving…' : 'Save picture' }}
            </button>
            <button v-if="patient.avatar_path && !avatarPreview" type="button" class="secondary small" :disabled="avatarBusy" @click="removeAvatar">
              Remove picture
            </button>
            <span class="photo-hint">PNG, JPEG or WebP · max 2 MB. Only people with your secure portal link can view it.</span>
          </div>
          <p v-if="avatarNotice" class="photo-notice" role="status">{{ avatarNotice }}</p>
          <p v-if="avatarError" class="form-error" role="alert">{{ avatarError }}</p>
          <p class="care-warning"><strong>Medical safety:</strong> Reports do not replace professional medical advice. Do not stop, increase or decrease medication unless directed by a qualified healthcare professional. Seek immediate emergency help for potentially life-threatening symptoms.</p>
          <div class="portal-shortcuts" aria-label="Patient portal shortcuts">
            <router-link v-for="section in portalSections.filter((item) => item.id !== 'overview')"
              :key="section.id" :to="portalSectionTarget(section.id)" class="portal-shortcut">
              <strong>{{ section.label }}</strong>
              <span v-if="section.id === 'prescriptions'">{{ prescriptions.length }} active records</span>
              <span v-else-if="section.id === 'messages'">{{ messages.length }} messages</span>
              <span v-else-if="section.id === 'reports'">{{ feedbackHistory.length + adherenceReports.length }} reports</span>
              <span v-else>{{ unreadNotifications }} unread</span>
            </router-link>
          </div>
        </section>
        
        <section v-if="activeSection === 'prescriptions'" class="prescriptions-section">
          <h2>Your prescriptions</h2>
          <article v-for="pr in prescriptions" :key="pr.id" class="prescription-card">
            <header class="pr-head">
              <div><h3>Prescription #{{ pr.id }}</h3><p class="muted">Issued {{ pr.issued_at }}</p></div>
              <span class="pill" :class="statusClass(pr.status)">{{ pr.status }}</span>
            </header>
            
            <div class="medicines">
              <div v-for="it in pr.items" :key="it.id" class="medicine-item">
                <div class="med-head">
                  <strong>{{ it.medicine_full_name || it.medicine_name }}</strong>
                  <span class="qty">{{ it.quantity }} units</span>
                </div>
                <div class="med-dosage">
                  <span class="dosage-icon">◷</span>
                  <span><strong>How to take:</strong> {{ it.dosage || 'As directed by your pharmacist' }}</span>
                </div>
                
                <!-- PATIENT FEEDBACK FORM -->
                <div class="feedback-box">
                  <p class="fb-title">Are you taking this medicine?</p>
                  <div class="fb-radios">
                    <label><input type="radio" :value="true" v-model="feedbackState[it.id].is_taking" @change="feedbackChanged(it.id)"> Yes</label>
                    <label><input type="radio" :value="false" v-model="feedbackState[it.id].is_taking" @change="feedbackChanged(it.id)"> No</label>
                  </div>

                  <p class="fb-title" style="margin-top:10px;">Did this medicine have the desired effect?</p>
                  <div class="fb-radios">
                    <label><input type="radio" :value="true" v-model="feedbackState[it.id].had_effect"> Yes</label>
                    <label><input type="radio" :value="false" v-model="feedbackState[it.id].had_effect"> No</label>
                  </div>
                  
                  <label class="fb-title" :for="`effect-${it.id}`">Did you experience an unwanted effect?</label>
                  <p class="care-note">If you are concerned about your health, contact a qualified healthcare professional. This form does not provide medical advice.</p>
                  <select :id="`effect-${it.id}`" v-model="feedbackState[it.id].effect_status" @change="feedbackChanged(it.id)" required>
                    <option value="">Select a response</option>
                    <option value="NONE">No unwanted effect experienced</option>
                    <option value="EXPERIENCED">Unwanted effect experienced</option>
                    <option value="UNSURE">Unsure whether the medicine caused an effect</option>
                  </select>
                  <template v-if="feedbackState[it.id].effect_status === 'EXPERIENCED' || feedbackState[it.id].effect_status === 'UNSURE'">
                    <label class="fb-title" :for="`description-${it.id}`">Describe what happened</label>
                    <textarea :id="`description-${it.id}`" v-model="feedbackState[it.id].description" @input="feedbackChanged(it.id)" maxlength="2000" :required="feedbackState[it.id].effect_status === 'EXPERIENCED'" placeholder="Describe the effect in your own words"></textarea>
                    <label class="fb-title" :for="`occurred-${it.id}`">When did it occur? (optional)</label>
                    <input :id="`occurred-${it.id}`" v-model="feedbackState[it.id].occurred_at" @change="feedbackChanged(it.id)" type="datetime-local">
                    <label class="fb-title" :for="`severity-${it.id}`">Severity as reported by you</label>
                    <select :id="`severity-${it.id}`" v-model="feedbackState[it.id].severity">
                      <option value="NONE">No unwanted effects</option>
                      <option value="MILD">Mild</option>
                      <option value="MODERATE">Moderate</option>
                      <option value="SEVERE">Severe</option>
                      <option value="OTHER">Other concern or change</option>
                    </select>
                    <label class="fb-title">Did it happen after taking the medication?</label>
                    <div class="fb-radios">
                      <label><input type="radio" :value="true" v-model="feedbackState[it.id].occurred_after_taking"> Yes</label>
                      <label><input type="radio" :value="false" v-model="feedbackState[it.id].occurred_after_taking"> No</label>
                    </div>
                    <label class="fb-title">Is the effect ongoing?</label>
                    <div class="fb-radios">
                      <label><input type="radio" :value="true" v-model="feedbackState[it.id].effect_ongoing"> Yes</label>
                      <label><input type="radio" :value="false" v-model="feedbackState[it.id].effect_ongoing"> No</label>
                    </div>
                    <label class="fb-title">Have you already contacted a healthcare professional?</label>
                    <div class="fb-radios">
                      <label><input type="radio" :value="true" v-model="feedbackState[it.id].contacted_healthcare_professional"> Yes</label>
                      <label><input type="radio" :value="false" v-model="feedbackState[it.id].contacted_healthcare_professional"> No</label>
                    </div>
                    <label class="fb-title" :for="`comments-${it.id}`">Additional comments (optional)</label>
                    <textarea :id="`comments-${it.id}`" v-model="feedbackState[it.id].additional_comments" maxlength="2000"></textarea>
                  </template>

                  <div class="adherence-box">
                    <p class="fb-title">Medication adherence report</p>
                    <select v-model="feedbackState[it.id].adherence_status" aria-label="Medication adherence status">
                      <option value="TAKING_AS_PRESCRIBED">Taking medication as prescribed</option>
                      <option value="MISSED_DOSE">Missed a dose</option>
                      <option value="STOPPED_TAKING">Stopped taking medication</option>
                      <option value="DIFFICULTY_TAKING">Having difficulty taking medication</option>
                      <option value="NEEDS_ASSISTANCE">Need assistance or clarification</option>
                    </select>
                    <label class="fb-title">Did you take your scheduled dose?</label>
                    <div class="fb-radios">
                      <label><input type="radio" :value="true" v-model="feedbackState[it.id].took_scheduled_dose"> Yes</label>
                      <label><input type="radio" :value="false" v-model="feedbackState[it.id].took_scheduled_dose"> No</label>
                    </div>
                    <label v-if="feedbackState[it.id].adherence_status === 'MISSED_DOSE'" class="fb-title" :for="`missed-${it.id}`">Reason for missed dose</label>
                    <textarea v-if="feedbackState[it.id].adherence_status === 'MISSED_DOSE'" :id="`missed-${it.id}`" v-model="feedbackState[it.id].missed_dose_reason" maxlength="1000"></textarea>
                    <label class="fb-title" :for="`adherence-comments-${it.id}`">Additional comments (optional)</label>
                    <textarea :id="`adherence-comments-${it.id}`" v-model="feedbackState[it.id].adherence_comments" maxlength="2000"></textarea>
                    <button type="button" class="secondary small" :disabled="feedbackState[it.id].saving" @click="submitAdherence(it.id)">Submit adherence report</button>
                  </div>
                  
                  <div class="fb-actions">
                    <button @click="submitFeedback(it.id)" :disabled="feedbackState[it.id].saving" class="primary small">
                      {{ feedbackState[it.id].saving ? 'Saving…' : 'Send to Pharmacist' }}
                    </button>
                    <span v-if="feedbackState[it.id].saved" class="saved-msg">✓ Thank you, the pharmacy has been notified.</span>
                  </div>
                  <p v-if="feedbackState[it.id].error" class="form-error" role="alert">{{ feedbackState[it.id].error }}</p>
                </div>
              </div>
            </div>
          </article>
        </section>

        <section v-if="activeSection === 'messages'" class="prescriptions-section">
          <h2>Private messages</h2>
          <div class="patient-chat">
            <header class="patient-chat-head">
              <span class="chat-avatar">
                <img v-if="latestStaffMessage" :src="portalAvatarUrl(latestStaffMessage.sender_user_id)" alt="Pharmacist profile picture">
                <span v-else aria-hidden="true">✚</span>
              </span>
              <div><strong>{{ patient.pharmacy_name }}</strong><small>Conversation with your pharmacy team</small></div>
            </header>
            <div ref="conversationThread" class="patient-chat-thread" role="log"
              aria-label="Messages with your pharmacy" aria-live="polite">
              <div v-if="!messages.length" class="patient-chat-empty">
                Messages from your pharmacy and your replies will appear here.
              </div>
              <div v-for="message in messages" :key="message.id" class="patient-message-entry"
                :class="{ outgoing: message.sender_kind === 'PATIENT' }">
                <span class="patient-message-avatar">
                  <img v-if="message.sender_kind === 'STAFF' && message.sender_avatar_path && message.sender_user_id"
                    :src="portalAvatarUrl(message.sender_user_id)" alt="">
                  <img v-else-if="message.sender_kind === 'PATIENT' && patient.avatar_path"
                    :src="patientAvatarUrl" alt="">
                  <span v-else>
                    {{ (message.sender_kind === 'STAFF' ? message.sender_name : patient.full_name)?.slice(0, 1).toLocaleUpperCase() }}
                  </span>
                </span>
                <article class="patient-message">
                  <strong>{{ message.sender_kind === 'STAFF' ? (message.sender_name || 'Pharmacy team') : 'You' }}</strong>
                  <p>{{ message.body }}</p>
                  <footer>
                    <time :datetime="message.created_at">{{ new Date(message.created_at).toLocaleString() }}</time>
                    <span v-if="message.sender_kind === 'PATIENT' && message.read_at">Read by pharmacy</span>
                  </footer>
                </article>
              </div>
            </div>
            <form class="patient-composer" @submit.prevent="sendMessage">
              <label class="sr-only" for="patient-message">Write a private message</label>
              <textarea id="patient-message" v-model="conversationDraft" maxlength="4000" rows="2"
                placeholder="Write a private message…" @keydown="handleMessageKeydown"></textarea>
              <button class="primary small" :disabled="!conversationDraft.trim() || sendingMessage">
                {{ sendingMessage ? 'Sending…' : 'Send message' }}
              </button>
              <span class="composer-hint">Enter to send · Shift+Enter for a new line</span>
            </form>
            <p v-if="messageError" class="form-error" role="alert">{{ messageError }}</p>
          </div>
        </section>

        <section v-if="activeSection === 'reports'" class="prescriptions-section">
          <h2>Medication follow-up history</h2>
          <div v-if="!adherenceReports.length" class="history-empty">No adherence reports submitted yet.</div>
          <article v-for="entry in adherenceReports" :key="entry.id" class="history-item">
            <div><strong>{{ entry.medicine_name }}</strong><p>{{ entry.status.replaceAll('_', ' ') }}</p></div>
            <div class="history-meta"><span>{{ entry.follow_up_status }}</span><time>{{ new Date(entry.submitted_at).toLocaleString() }}</time></div>
          </article>
          <h2>Your feedback history</h2>
          <div v-if="!feedbackHistory.length" class="history-empty">No feedback submitted yet.</div>
          <article v-for="entry in feedbackHistory" :key="entry.id" class="history-item">
            <div><strong>{{ entry.medicine_name }}</strong><p>{{ entry.description || ({ NONE: 'No unwanted effect reported', UNSURE: 'Unsure whether the medicine caused an effect' })[entry.effect_status] }}</p></div>
            <div class="history-meta"><span>{{ statusLabel(entry.status) }}</span><time>{{ new Date(entry.submitted_at).toLocaleString() }}</time></div>
            <p v-if="entry.staff_response" class="staff-response">Pharmacy response: {{ entry.staff_response }}</p>
          </article>
        </section>

        <section v-if="activeSection === 'notifications'" class="prescriptions-section">
          <h2>Notifications</h2>
          <div v-if="!notifications.length" class="history-empty">No notifications yet.</div>
          <article v-for="entry in notifications" :key="entry.id" class="history-item notification-row">
            <div><strong>{{ entry.title }}</strong><p>{{ entry.body }}</p></div>
            <div class="history-meta"><time>{{ new Date(entry.created_at).toLocaleString() }}</time><button v-if="!entry.read_at" class="secondary small" @click="markNotificationRead(entry.id)">Mark read</button></div>
          </article>
        </section>
      </template>
    </main>
  </div>
</template>

<style scoped>
.portal { min-height: 100vh; background: #f4f8fa; color: #1c3a4c; }
.portal-head { padding: 20px 32px; background: #fff; border-bottom: 1px solid #e5ecef; }
.brand { display: flex; align-items: center; gap: 10px; }
.brand strong { display: block; font: 800 16px Manrope, sans-serif; color: #142f43; }
.brand small { font-size: 9px; letter-spacing: 2px; color: #6c8290; }
.portal-nav { max-width:760px; display:flex; gap:6px; overflow-x:auto; margin:0 auto; padding:14px 20px 0; scrollbar-width:thin; }
.portal-tab { display:flex; align-items:center; gap:7px; flex:0 0 auto; padding:9px 12px; border-radius:9px 9px 0 0; color:#526772; text-decoration:none; font-size:12px; font-weight:700; }
.portal-tab:hover,.portal-tab:focus-visible { background:#e7f2ef; color:#087a69; outline:none; }
.portal-tab.active { background:#fff; color:#087a69; box-shadow:inset 0 2px #078c78; }
.portal-tab-count { display:inline-grid; min-width:17px; height:17px; place-items:center; border-radius:10px; padding:0 4px; background:#e63946; color:#fff; font-size:10px; }
.portal-main { max-width: 720px; margin: 0 auto; padding: 28px 20px 60px; }
.welcome-card { background: #fff; border: 1px solid #e5ecef; border-radius: 16px; padding: 26px; margin-bottom: 16px; }
.portal-shortcuts { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:9px; margin-top:18px; }
.portal-shortcut { display:flex; flex-direction:column; gap:5px; padding:12px; border:1px solid #e5ecef; border-radius:9px; background:#fbfdfc; color:#17384b; text-decoration:none; }
.portal-shortcut:hover,.portal-shortcut:focus-visible { border-color:#078c78; background:#f2faf7; outline:none; }
.portal-shortcut strong { font-size:12px; }
.portal-shortcut span { color:#7d8e99; font-size:10px; }
.welcome-profile { display:flex; align-items:center; gap:16px; }
.patient-profile-photo { width:76px; height:76px; flex:0 0 auto; display:grid; place-items:center; overflow:hidden; border:2px solid #fff; border-radius:50%; background:#e2f7ed; box-shadow:0 5px 16px #15364a14; color:#07836c; font-size:26px; font-weight:800; }
.patient-profile-photo img { width:100%; height:100%; object-fit:cover; }
.welcome-copy { min-width:0; }
.patient-photo-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin:14px 0 0 92px; }
.photo-hint { color:#7d8e99; font-size:10px; }
.photo-notice { margin:8px 0 0 92px; color:#07836c; font-size:11px; }
.welcome-card h1 { font: 800 26px Manrope, sans-serif; color: #142f43; margin: 0 0 8px; }
.muted { color: #7d8e99; font-size: 13px; margin: 0; line-height: 1.6; }
.prescriptions-section h2 { font: 800 18px Manrope, sans-serif; color: #142f43; margin: 24px 0 14px; }
.prescription-card { background: #fff; border: 1px solid #e5ecef; border-radius: 14px; padding: 20px; margin-bottom: 14px; }
.pr-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; }
.pr-head h3 { font: 700 15px Manrope, sans-serif; color: #17384b; margin: 0 0 4px; }
.medicines { display: flex; flex-direction: column; gap: 16px; }
.medicine-item { background: #f9fcfb; border: 1px solid #e5ecef; border-radius: 10px; padding: 16px; }
.med-head { display: flex; justify-content: space-between; margin-bottom: 8px; }
.med-head strong { font: 700 14px Manrope, sans-serif; color: #17384b; }
.qty { font-size: 11px; color: #94a1a8; }
.med-dosage { display: flex; gap: 8px; font-size: 13px; color: #334d5a; margin-bottom: 16px; }
.dosage-icon { display: inline-flex; width: 20px; height: 20px; border-radius: 50%; background: #e2f7ed; color: #07836c; align-items: center; justify-content: center; font-size: 12px; }
.feedback-box { background: #fff; border: 1px dashed #cbd5e1; border-radius: 8px; padding: 14px; }
.care-warning { margin:14px 0 0; padding:10px 12px; border-radius:8px; background:#fff4db; color:#785218; font-size:12px; line-height:1.5; }
.adherence-box { margin-top:14px; padding-top:12px; border-top:1px solid #eef4f6; }
.secondary.small { padding:8px 12px; border:1px solid #dce5e9; border-radius:8px; background:#fff; color:#354a58; font-weight:700; cursor:pointer; }
.patient-chat { display:grid; grid-template-rows:auto minmax(210px,340px) auto auto; overflow:hidden; background:#fff; border:1px solid #e5ecef; border-radius:12px; }
.patient-chat-head { display:flex; align-items:center; gap:11px; padding:14px 16px; border-bottom:1px solid #edf1f2; }
.patient-chat-head strong,.patient-chat-head small { display:block; }
.patient-chat-head strong { color:#17384b; font-size:13px; }
.patient-chat-head small { margin-top:4px; color:#7d8e99; font-size:11px; }
.chat-avatar { width:36px; height:36px; display:grid; place-items:center; overflow:hidden; border-radius:50%; background:#e2f7ed; color:#07836c; font-size:16px; }
.chat-avatar img { width:100%; height:100%; object-fit:cover; }
.patient-chat-thread { display:flex; flex-direction:column; gap:8px; overflow:auto; padding:16px; background:#f5f8f7; }
.patient-chat-empty { align-self:center; margin:auto; max-width:300px; color:#7d8e99; text-align:center; font-size:12px; line-height:1.55; }
.patient-message-entry { align-self:flex-start; display:flex; align-items:flex-end; gap:7px; max-width:min(90%,560px); }
.patient-message-entry.outgoing { align-self:flex-end; flex-direction:row-reverse; }
.patient-message-avatar { width:26px; height:26px; flex:0 0 auto; display:grid; place-items:center; overflow:hidden; border-radius:50%; background:#e2f7ed; color:#07836c; font-size:10px; font-weight:800; }
.patient-message-avatar img { width:100%; height:100%; object-fit:cover; }
.patient-message { max-width:calc(100% - 33px); padding:9px 12px 7px; border:1px solid #e5ebed; border-radius:13px 13px 13px 4px; background:#fff; box-shadow:0 1px 2px #17384b0b; }
.patient-message-entry.outgoing .patient-message { border-color:#d3eae2; border-radius:13px 13px 4px 13px; background:#e6f5ef; }
.patient-message strong { display:block; color:#526772; font-size:10px; }
.patient-message p { margin:5px 0; color:#233e4d; font-size:13px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; }
.patient-message footer { display:flex; justify-content:flex-end; gap:8px; color:#7d8e99; font-size:9px; }
.patient-composer { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:end; gap:9px; padding:12px 14px; border-top:1px solid #edf1f2; }
.patient-composer textarea { flex:1; min-height:42px; max-height:120px; resize:vertical; margin:0; }
.patient-composer .primary:disabled { opacity:.55; cursor:not-allowed; }
.composer-hint { grid-column:1/-1; margin:-3px 0 0 2px; color:#93a0a7; font-size:9px; }
.patient-chat .form-error { margin:0; padding:0 14px 12px; }
.sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
.notification-row { align-items:center; }
.fb-title { font-size: 12px; font-weight: 700; color: #354a58; margin: 0 0 6px; }
.care-note { color:#6c8290; font-size:11px; line-height:1.5; margin:0 0 10px; }
.fb-radios { display: flex; gap: 16px; font-size: 13px; margin-bottom: 10px; }
.fb-radios label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
textarea, select, input[type="datetime-local"] { width: 100%; padding: 10px; border: 1px solid #dce5e9; border-radius: 8px; font-family: inherit; font-size: 12px; margin: 5px 0 10px; background: #fff; }
.fb-actions { display: flex; align-items: center; gap: 12px; margin-top: 10px; }
.primary.small { padding: 8px 14px; font-size: 12px; background: #078c78; color: #fff; border: 0; border-radius: 8px; font-weight: 700; cursor: pointer; }
.saved-msg { color: #07836c; font-size: 12px; font-weight: 700; }
.form-error { color: #b8404b; font-size: 12px; margin: 8px 0 0; }
.history-empty, .history-item { background: #fff; border: 1px solid #e5ecef; border-radius: 10px; padding: 14px 16px; margin-bottom: 8px; }
.history-item { display: grid; grid-template-columns: 1fr auto; gap: 8px 14px; }
.history-item p { margin: 5px 0 0; color: #526772; font-size: 12px; }
.history-meta { display: flex; flex-direction: column; align-items: flex-end; gap: 5px; color: #6c8290; font-size: 11px; }
.staff-response { grid-column: 1 / -1; border-top: 1px solid #eef4f6; padding-top: 8px; }
.pill { display: inline-block; padding: 5px 10px; border-radius: 20px; font-size: 10px; font-weight: 700; }
.pill.green { background: #e2f7ed; color: #07836c; }
.pill.gray { background: #eef4f6; color: #6c8290; }
.pill.amber { background: #fff4db; color: #a9791b; }
.error-card { background: #fff; border: 1px solid #f5c6cb; border-radius: 16px; padding: 40px 24px; text-align: center; }
.error-card h2 { color: #b8404b; margin: 0 0 10px; }
.empty { text-align: center; padding: 30px; color: #8b9ba3; }
@media(max-width:560px) {
  .portal-head { padding:16px 18px; }
  .portal-nav { padding:12px 12px 0; }
  .portal-tab { padding:9px 10px; font-size:11px; }
  .portal-main { padding:20px 12px 40px; }
  .welcome-card { padding:18px; }
  .portal-shortcuts { grid-template-columns:1fr; }
  .patient-chat-thread { padding:12px 10px; }
  .patient-message-entry { max-width:96%; }
  .patient-composer { grid-template-columns:1fr; }
  .patient-composer .primary { align-self:flex-end; }
  .composer-hint { display:none; }
  .welcome-profile { align-items:flex-start; }
  .patient-profile-photo { width:58px; height:58px; font-size:21px; }
  .patient-photo-actions,.photo-notice { margin-left:0; }
}
</style>
