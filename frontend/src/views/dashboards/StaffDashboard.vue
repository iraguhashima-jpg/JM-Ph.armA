<script setup>
import { ref, onMounted } from 'vue';
import api from '../../api';

defineProps({ data: Object, money: Function, first: String });
const requests = ref([]);
const requestType = ref('BREAK');
const reason = ref('');
const requestBusy = ref(false);
const requestNotice = ref('');
const requestError = ref('');

async function loadRequests() {
  try { requests.value = (await api.get('/staff-requests')).data; }
  catch (error) { requestError.value = error.response?.data?.error || 'Could not load requests.'; }
}

async function submitRequest() {
  requestBusy.value = true;
  requestError.value = '';
  requestNotice.value = '';
  try {
    await api.post('/staff-requests', { request_type: requestType.value, reason: reason.value });
    reason.value = '';
    requestNotice.value = 'Request submitted to the pharmacy owner.';
    await loadRequests();
  } catch (error) { requestError.value = error.response?.data?.error || 'Could not submit request.'; }
  finally { requestBusy.value = false; }
}

onMounted(loadRequests);
</script>
<template>
  <div>
    <section class="hero-block staff">
      <div class="role-pill staff">STAFF</div>
      <h2>Hi {{ first }}</h2>
      <p class="muted">Record sales, look up patients, check stock availability. Pricing, reports and staff management are for the owner and pharmacist.</p>
    </section>

    <!-- Staff-specific: my sales today -->
    <section class="my-stats">
      <div class="big-stat">
        <span class="k">My sales today</span>
        <strong>{{ money(data.staffPersonal?.mySalesTodayTotal || 0) }}</strong>
        <span class="sub">{{ data.staffPersonal?.mySalesTodayCount || 0 }} transactions</span>
      </div>
      <div class="big-stat alt">
        <span class="k">My sales this week</span>
        <strong>{{ money(data.staffPersonal?.mySalesWeekTotal || 0) }}</strong>
        <span class="sub">{{ data.staffPersonal?.mySalesWeekCount || 0 }} transactions</span>
      </div>
    </section>

    <!-- Staff quick actions -->
    <section class="quick-actions">
      <router-link to="/sales" class="quick-action primary">＋ Record a sale</router-link>
      <router-link to="/patients" class="quick-action">☺ Look up a patient</router-link>
    </section>

    <section class="request-panel">
      <div class="panel-head"><h4>Request approval</h4><p>Submit a request before leaving the pharmacy floor.</p></div>
      <form class="request-form" @submit.prevent="submitRequest">
        <label>Request type<select v-model="requestType" required><option value="BREAK">Break</option><option value="RESTROOM">Restroom break</option><option value="LEAVE">Temporary leave</option><option value="STOCK_REPLENISHMENT">Stock replenishment</option><option value="OTHER">Other</option></select></label>
        <label>Reason (optional)<textarea v-model="reason" maxlength="1000" rows="2" placeholder="Briefly explain your request"></textarea></label>
        <button class="request-submit" :disabled="requestBusy">{{ requestBusy ? 'Submitting…' : 'Submit request' }}</button>
      </form>
      <p v-if="requestNotice" class="request-notice">{{ requestNotice }}</p>
      <p v-if="requestError" class="request-error" role="alert">{{ requestError }}</p>
      <div class="request-history"><strong>My recent requests</strong><p v-if="!requests.length" class="muted">No requests submitted.</p>
        <div v-for="request in requests" :key="request.id" class="request-line"><span>{{ request.request_type.replace('_', ' ') }}</span><span class="request-status" :class="request.status.toLowerCase()">{{ request.status }}</span><small>{{ new Date(request.submitted_at).toLocaleString() }}</small><small v-if="request.reviewer_response">{{ request.reviewer_response }}</small></div>
      </div>
    </section>

    <!-- Staff-visible info -->
    <section class="panel">
      <div class="panel-head"><h4>My recent sales</h4></div>
      <div v-if="data.recentSales?.length" class="table-wrap">
        <table>
          <thead><tr><th>Receipt</th><th>Medicine</th><th>Qty</th><th>Total</th><th>Time</th></tr></thead>
          <tbody>
            <tr v-for="s in data.recentSales.filter(x => x.sold_by === data.userId || true).slice(0,6)" :key="s.id">
              <td class="mono">{{ s.receipt_number }}</td>
              <td>{{ s.medicine_name }}</td>
              <td>{{ s.quantity }}</td>
              <td>{{ money(s.total) }}</td>
              <td class="muted">{{ new Date(s.created_at).toLocaleTimeString() }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty">No sales recorded yet. Click <b>Record a sale</b> to start.</div>
    </section>

    <!-- Stock alerts (staff can see these to inform customers) -->
    <section class="panel">
      <div class="panel-head"><h4>Out of stock (so you can tell customers)</h4></div>
      <div v-if="data.lowStock.length" class="alert-list">
        <div v-for="m in data.lowStock.slice(0,6)" :key="m.id" class="alert-row">
          <span class="alert-icon">!</span>
          <div class="alert-info"><strong>{{ m.name }}</strong><small>{{ m.sku }}</small></div>
          <span class="pill" :class="m.stock === 0 ? 'red' : 'amber'">{{ m.stock === 0 ? 'OUT' : `${m.stock} left` }}</span>
        </div>
      </div>
      <div v-else class="empty">All products are available.</div>
    </section>
  </div>
</template>
<style scoped>
.hero-block.staff { background: linear-gradient(135deg, #f0a14b, #d58430); color: #fff; border-radius: 16px; padding: 24px 26px; margin-bottom: 18px; }
.role-pill { display: inline-block; font-size: 10px; font-weight: 800; letter-spacing: 1.4px; background: rgba(255,255,255,0.25); color: #fff; padding: 4px 10px; border-radius: 20px; margin-bottom: 10px; }
.hero-block h2 { font: 800 24px Manrope, sans-serif; margin: 0 0 6px; color: #fff; }
.hero-block .muted { color: rgba(255,255,255,0.9); font-size: 13px; margin: 0; max-width: 560px; line-height: 1.55; }
.my-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 18px; }
.big-stat { background: #fff; border: 1px solid #e5ecef; border-radius: 14px; padding: 22px 24px; }
.big-stat.alt { border-color: #f0dfa8; background: #fffaf0; }
.big-stat .k { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #94a1a8; font-weight: 700; }
.big-stat strong { display: block; font: 800 30px Manrope, sans-serif; color: #17384b; margin: 8px 0 4px; letter-spacing: -0.4px; }
.big-stat .sub { font-size: 12px; color: #94a1a8; }
.quick-actions { display: grid; grid-template-columns: repeat(auto-fit,minmax(220px,1fr)); gap: 10px; margin-bottom: 18px; }
.quick-action { display: flex; align-items: center; gap: 10px; padding: 16px 18px; border-radius: 12px; border: 1px solid #e5ecef; background: #fff; color: #244a5c; font-size: 14px; font-weight: 700; text-decoration: none; }
.quick-action.primary { background: linear-gradient(135deg,#f0a14b,#d58430); color: #fff; border-color: transparent; }
.request-panel { background:#fff; border:1px solid #e5ecef; border-radius:10px; margin-bottom:18px; overflow:hidden; }
.request-panel .panel-head { padding:16px 18px 10px; border-bottom:1px solid #eef4f6; }
.panel-head h4 { margin:0 0 4px; color:#17384b; font-size:14px; }
.panel-head p { margin:0; color:#71838e; font-size:11px; }
.request-form { display:grid; grid-template-columns:1fr 2fr auto; align-items:end; gap:12px; padding:14px 18px; }
.request-form label { display:grid; gap:5px; color:#526772; font-size:11px; font-weight:700; }
.request-form select,.request-form textarea { width:100%; border:1px solid #dce5e9; border-radius:7px; padding:9px; font:inherit; background:#fff; }
.request-submit { background:#078c78; color:#fff; border:0; border-radius:7px; padding:10px 13px; font:700 11px inherit; cursor:pointer; }
.request-submit:disabled { opacity:.6; }
.request-notice,.request-error { margin:0 18px 10px; font-size:12px; color:#087762; }
.request-error { color:#b8404b; }
.request-history { padding:10px 18px 14px; border-top:1px solid #eef4f6; }
.request-history > strong { font-size:12px; color:#17384b; }
.request-line { display:grid; grid-template-columns:1fr auto; gap:5px 12px; padding:9px 0; border-bottom:1px solid #f0f3f4; font-size:11px; color:#526772; }
.request-line small { grid-column:1/-1; color:#8999a2; }
.request-status { font-weight:700; }.request-status.pending { color:#a9791b; }.request-status.approved { color:#07836c; }.request-status.rejected { color:#b8404b; }
.panel { background: #fff; border: 1px solid #e5ecef; border-radius: 14px; overflow: hidden; margin-bottom: 18px; }
.panel-head { padding: 18px 20px 12px; border-bottom: 1px solid #eef4f6; }
.panel-head h4 { font: 700 13px Manrope, sans-serif; color: #1c3a4c; margin: 0; }
.table-wrap { overflow: auto; }
table { width: 100%; border-collapse: collapse; }
th { text-align: left; background: #f8fafb; color: #8999a2; font-size: 9px; font-weight: 700; padding: 10px 14px; text-transform: uppercase; }
td { padding: 11px 14px; font-size: 12px; color: #526772; border-bottom: 1px solid #f0f3f4; }
.mono { font-family: ui-monospace, Menlo, monospace; font-size: 10px; color: #6c8290; }
.muted { color: #94a1a8; font-size: 11px; }
.alert-list { padding: 0 18px 12px; }
.alert-row { display: flex; align-items: center; gap: 10px; padding: 12px 0; border-top: 1px solid #f0f3f4; }
.alert-icon { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 8px; background: #fff0e1; color: #bf7d25; font-weight: 800; }
.alert-info { flex: 1; } .alert-info strong { display: block; font-size: 12px; } .alert-info small { font-size: 10px; color: #94a1a8; }
.pill { padding: 4px 8px; border-radius: 6px; font-size: 10px; font-weight: 700; }
.pill.red { background: #ffebed; color: #c14956; }
.pill.amber { background: #fff4db; color: #a9791b; }
.empty { padding: 22px; text-align: center; color: #8b9ba3; font-size: 12px; }
@media (max-width: 650px) { .request-form { grid-template-columns:1fr; } }
</style>
