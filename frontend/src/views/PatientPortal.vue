<script setup>
import { ref, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import api from '../api';

const route = useRoute();
const token = route.params.token;
const patient = ref(null);
const prescriptions = ref([]);
const feedbackHistory = ref([]);
const loading = ref(true);
const error = ref('');
const feedbackState = ref({});

async function load() {
  try {
    const [p, pr, history] = await Promise.all([
      api.get(`/patient-portal/${token}`),
      api.get(`/patient-portal/${token}/prescriptions`),
      api.get(`/patient-portal/${token}/feedback`)
    ]);
    patient.value = p.data.patient;
    prescriptions.value = pr.data.prescriptions;
    feedbackHistory.value = history.data.feedback;
    
    // Initialize feedback state
    prescriptions.value.forEach(pr => {
      pr.items.forEach(it => {
        feedbackState.value[it.id] = {
          is_taking: it.patient_is_taking,
          effect_status: it.patient_effect === true ? 'EXPERIENCED' : it.patient_effect === false ? 'NONE' : '',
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

onMounted(load);
</script>

<template>
  <div class="portal">
    <header class="portal-head">
      <div class="brand"><span class="brand-mark small">✚</span><div><strong>MediFlow</strong><small>PATIENT PORTAL</small></div></div>
    </header>
    <main class="portal-main">
      <div v-if="loading" class="empty">Loading…</div>
      <div v-else-if="error" class="error-card"><h2>Link not available</h2><p>{{ error }}</p></div>
      <template v-else>
        <section class="welcome-card">
          <h1>Hello, {{ patient.full_name.split(' ')[0] }}</h1>
          <p class="muted">This is your personal page from <strong>{{ patient.pharmacy_name }}</strong>. Below you can see your prescriptions and tell your pharmacist how you are doing.</p>
        </section>
        
        <section class="prescriptions-section">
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
                  </template>
                  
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

        <section class="prescriptions-section">
          <h2>Your feedback history</h2>
          <div v-if="!feedbackHistory.length" class="history-empty">No feedback submitted yet.</div>
          <article v-for="entry in feedbackHistory" :key="entry.id" class="history-item">
            <div><strong>{{ entry.medicine_name }}</strong><p>{{ entry.description || ({ NONE: 'No unwanted effect reported', UNSURE: 'Unsure whether the medicine caused an effect' })[entry.effect_status] }}</p></div>
            <div class="history-meta"><span>{{ statusLabel(entry.status) }}</span><time>{{ new Date(entry.submitted_at).toLocaleString() }}</time></div>
            <p v-if="entry.staff_response" class="staff-response">Pharmacy response: {{ entry.staff_response }}</p>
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
.portal-main { max-width: 720px; margin: 0 auto; padding: 28px 20px 60px; }
.welcome-card { background: #fff; border: 1px solid #e5ecef; border-radius: 16px; padding: 26px; margin-bottom: 16px; }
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
</style>
