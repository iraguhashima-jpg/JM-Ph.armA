<script setup>
import { computed, watch, nextTick, ref, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import api from '../api';

const auth = useAuthStore();
const router = useRouter();
const route = useRoute();

const NAV = [
  { name: 'dashboard',       label: 'Home',           icon: '▦' },
  { name: 'sales',           label: 'Sales',          icon: '↗', roles: ['OWNER','PHARMACIST','STAFF'] },
  { name: 'patients',        label: 'Patients',       icon: '☺', roles: ['OWNER','PHARMACIST','STAFF'] },
  { name: 'prescriptions',   label: 'Prescriptions',  icon: '℞', roles: ['OWNER','PHARMACIST'] },
  { name: 'feedback',        label: 'Feedback',       icon: '⚠', roles: ['OWNER','PHARMACIST'] },
  { name: 'patientFollowUp', label: 'Messages',       icon: '☏', roles: ['OWNER','PHARMACIST'] },
  { name: 'reminders',       label: 'Reminders',      icon: '✉', roles: ['OWNER','PHARMACIST'] },
  { name: 'medicines',       label: 'Medicines',      icon: '▤', roles: ['OWNER','PHARMACIST'] },
  { name: 'inventory',       label: 'Inventory',      icon: '▣', roles: ['OWNER','PHARMACIST'] },
  { name: 'reports',         label: 'Reports',        icon: '▥', roles: ['OWNER','PHARMACIST'] },
  { name: 'insurances',      label: 'Insurances',     icon: '☂', roles: ['OWNER'] },
  { name: 'insuranceClaims', label: 'Claims',         icon: '⎙', roles: ['OWNER','PHARMACIST'] },
  { name: 'users',           label: 'Staff',          icon: '◉', roles: ['OWNER'] },
  { name: 'pharmacy',        label: 'Pharmacy',       icon: '⚕', roles: ['OWNER'] },
  { name: 'account',         label: 'Account',        icon: '⚙' }
];

const visibleNav = computed(() => NAV.filter((n) => !n.roles || n.roles.includes(auth.user?.role)));

// --- Notification Bell Logic ---
const alerts = ref([]);
const unreadCount = ref(0);
const showNotifications = ref(false);
const soundEnabled = ref(false);
const notificationError = ref('');
const deletingNotificationIds = ref(new Set());
let alertTimer = null;
let knownNotificationIds = new Set();
let audioContext = null;

async function loadAlerts() {
  try {
    const r = await api.get('/notifications');
    const incoming = r.data.notifications || [];
    const nextIds = new Set(incoming.map((item) => item.id));
    if (knownNotificationIds.size && [...nextIds].some((id) => !knownNotificationIds.has(id)) && soundEnabled.value) playNotificationSound();
    knownNotificationIds = nextIds;
    alerts.value = incoming;
    unreadCount.value = r.data.unreadCount || 0;
    notificationError.value = '';
  } catch (e) { notificationError.value = e.response?.data?.error || 'Notifications are unavailable.'; }
}

onMounted(() => {
  loadAlerts();
  alertTimer = setInterval(loadAlerts, 15000);
});

onBeforeUnmount(() => {
  if (alertTimer) clearInterval(alertTimer);
});

function toggleNotifications() {
  showNotifications.value = !showNotifications.value;
  if (soundEnabled.value && audioContext?.state === 'suspended') audioContext.resume().catch(() => {});
}

function playNotificationSound() {
  try {
    if (!audioContext || audioContext.state === 'closed') audioContext = new AudioContext();
    if (audioContext.state !== 'running') return;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = 740;
    gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, audioContext.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.22);
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + 0.23);
  } catch { /* Sound is optional; the notification remains visible. */ }
}

async function toggleSound() {
  soundEnabled.value = !soundEnabled.value;
  if (soundEnabled.value) {
    try {
      audioContext = new AudioContext();
      await audioContext.resume();
      playNotificationSound();
    } catch { soundEnabled.value = false; }
  }
}

async function openNotification(item) {
  if (!item.read_at) {
    try {
      await api.patch(`/notifications/${item.id}/read`);
      item.read_at = new Date().toISOString();
      unreadCount.value = Math.max(0, unreadCount.value - 1);
    } catch (e) { notificationError.value = e.response?.data?.error || 'Could not mark notification read.'; }
  }
  if (item.entity_type === 'FEEDBACK') router.push({ name: 'feedback' });
  if (item.entity_type === 'CONVERSATION') router.push({ name: 'patientFollowUp' });
  if (item.entity_type === 'ADHERENCE') router.push({ name: 'patientFollowUp' });
  if (item.entity_type === 'STAFF_JOIN_REQUEST') router.push({ name: 'users' });
  if (item.entity_type === 'STAFF_REQUEST') router.push({ name: 'dashboard' });
  showNotifications.value = false;
}

async function deleteNotification(item) {
  if (deletingNotificationIds.value.has(item.id)) return;
  deletingNotificationIds.value = new Set(deletingNotificationIds.value).add(item.id);
  try {
    await api.delete(`/notifications/${item.id}`);
    alerts.value = alerts.value.filter((alert) => alert.id !== item.id);
    if (!item.read_at) unreadCount.value = Math.max(0, unreadCount.value - 1);
    notificationError.value = '';
  } catch (e) {
    notificationError.value = e.response?.data?.error || 'Could not delete notification.';
  } finally {
    const deleting = new Set(deletingNotificationIds.value);
    deleting.delete(item.id);
    deletingNotificationIds.value = deleting;
  }
}

function profileAvatarUrl() {
  const base = import.meta.env.VITE_API_BASE?.trim().replace(/\/$/, '') || '/api';
  return `${base}/profile/avatar`;
}

async function logout() {
  await auth.logout();
  router.push({ name: 'login' });
}

// Scroll to top on page change
watch(() => route.fullPath, async () => {
  await nextTick();
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  document.querySelectorAll('.main, .app-shell, body, html').forEach((el) => {
    if (el) el.scrollTop = 0;
  });
});
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark small">✚</span>
        <div><strong>JM PHARMA</strong><small>PHARMACY</small></div>
      </div>
      <p class="side-label">WORKSPACE</p>
      <div class="role-chip" :class="auth.user?.role?.toLowerCase()">{{ auth.user?.role }}</div>

      <router-link
        v-for="n in visibleNav"
        :key="n.name"
        :to="{ name: n.name }"
        class="nav-item"
        active-class="active">
        <span>{{ n.icon }}</span>{{ n.label }}
      </router-link>

      <div class="sidebar-bottom">
        <div class="profile-dot">
          <img v-if="auth.user?.avatar_path" :src="profileAvatarUrl()" alt="">
          <span v-else>{{ auth.user?.name?.slice(0, 1) }}</span>
        </div>
        <div class="profile-text">
          <strong>{{ auth.user?.name }}</strong>
          <small>{{ auth.user?.pharmacy_name || auth.user?.role }}</small>
        </div>
        <button class="logout" title="Sign out" @click="logout">↪</button>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div>
          <p class="eyebrow">PHARMACY MANAGEMENT</p>
          <h2><slot name="title">Workspace</slot></h2>
        </div>
        
        <div class="top-right">
          <!-- NOTIFICATION BELL -->
          <div class="notif-wrapper">
            <button class="notif-bell" @click="toggleNotifications" :class="{ 'has-alerts': unreadCount > 0 }" aria-label="Notifications">
              🔔
              <span v-if="unreadCount > 0" class="notif-badge">{{ unreadCount }}</span>
            </button>
            
            <div v-if="showNotifications" class="notif-dropdown">
              <div class="notif-head">
                <strong>Notifications</strong>
                <div><button class="sound-toggle" @click="toggleSound">{{ soundEnabled ? 'Mute sound' : 'Enable sound' }}</button><button @click="showNotifications = false" aria-label="Close">×</button></div>
              </div>
              <div v-if="notificationError" class="notif-empty error">{{ notificationError }}</div>
              <div v-else-if="alerts.length === 0" class="notif-empty">No notifications yet.</div>
              <article v-for="a in alerts" :key="a.id" class="notif-item" :class="{ unread: !a.read_at }">
                <button class="notif-open" @click="openNotification(a)">
                  <span class="notif-title"><strong>{{ a.title }}</strong></span>
                  <span class="notif-body">{{ a.body }}</span>
                  <time>{{ new Date(a.created_at).toLocaleString() }}</time>
                </button>
                <button class="notif-delete" :disabled="deletingNotificationIds.has(a.id)"
                  :aria-label="`Delete notification: ${a.title}`" @click="deleteNotification(a)">
                  {{ deletingNotificationIds.has(a.id) ? 'Deleting…' : 'Delete' }}
                </button>
              </article>
            </div>
          </div>

          <span class="status-dot"></span><span>System online</span>
          <div class="avatar">
            <img v-if="auth.user?.avatar_path" :src="profileAvatarUrl()" alt="">
            <span v-else>{{ auth.user?.name?.slice(0, 1) }}</span>
          </div>
        </div>
      </header>

      <slot />
    </main>
  </div>
</template>

<style scoped>
.app-shell { min-height: 100vh; display: flex; }
.sidebar {
  width: 230px; background: #102d40; color: #b7c9d2; padding: 24px 15px;
  display: flex; flex-direction: column; flex-shrink: 0;
}
.brand { display: flex; align-items: center; gap: 10px; padding: 0 8px 20px; color: #fff; }
.brand strong { display: block; font: 800 16px Manrope, sans-serif; letter-spacing: -0.5px; }
.brand small { font-size: 9px; letter-spacing: 2px; color: #8aa6b3; }
.side-label { font-size: 9px; letter-spacing: 1.5px; color: #72909e; font-weight: 800; padding: 0 13px; margin-bottom: 8px; }
.role-chip {
  display: inline-block; font-size: 9px; font-weight: 800; letter-spacing: 1px;
  padding: 4px 10px; border-radius: 12px; margin: 0 13px 12px;
  text-transform: uppercase; width: fit-content;
}
.role-chip.owner { background: #0d9c85; color: #fff; }
.role-chip.pharmacist { background: #1c7ed6; color: #fff; }
.role-chip.staff { background: #f0a14b; color: #fff; }
.nav-item {
  display: flex; align-items: center; gap: 12px; width: 100%;
  color: #adc1cb; padding: 11px 13px; border-radius: 9px; text-align: left;
  font-size: 12px; margin: 2px 0; text-decoration: none;
}
.nav-item span { width: 18px; text-align: center; font-size: 16px; }
.nav-item:hover, .nav-item.active { background: #1d4555; color: #fff; }
.nav-item.active { box-shadow: inset 3px 0 #24c6a5; }
.sidebar-bottom {
  margin-top: auto; padding: 20px 5px 0; border-top: 1px solid #284858;
  display: flex; align-items: center; gap: 9px;
}
.profile-dot, .avatar {
  width: 34px; height: 34px; display: grid; place-items: center;
  border-radius: 50%; background: #d4f1e6; color: #087a69; font-weight: 800;
  overflow: hidden;
}
.profile-dot img, .avatar img { width: 100%; height: 100%; object-fit: cover; border-radius: 50%; }
.profile-text { min-width: 0; flex: 1; }
.profile-text strong, .profile-text small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.profile-text strong { font-size: 11px; color: white; }
.profile-text small { font-size: 10px; color: #86a1ae; margin-top: 4px; }
.logout { border: 0; background: transparent; color: #a7c0ca; font-size: 20px; cursor: pointer; }
.main { flex: 1; min-width: 0; padding: 0 32px 40px; max-width: 1800px; margin: 0 auto; }
.topbar {
  height: 94px; border-bottom: 1px solid #e5ecef;
  display: flex; justify-content: space-between; align-items: center;
}
.topbar .eyebrow { margin: 0 0 4px; font-size: 9px; }
.topbar h2 { font: 800 23px Manrope, sans-serif; color: #15364a; margin: 0; }
.top-right { display: flex; align-items: center; gap: 12px; font-size: 11px; color: #7c8f99; }
.status-dot { width: 7px; height: 7px; border-radius: 50%; background: #17b890; }
.avatar { margin-left: 4px; width: 32px; height: 32px; }

/* Notification Bell */
.notif-wrapper { position: relative; margin-right: 12px; }
.notif-bell { background: none; border: none; font-size: 20px; cursor: pointer; position: relative; padding: 4px; }
.notif-bell.has-alerts { animation: swing 1s infinite alternate; }
@keyframes swing { from { transform: rotate(10deg); } to { transform: rotate(-10deg); } }
.notif-badge { position: absolute; top: -2px; right: -4px; background: #e63946; color: white; font-size: 10px; font-weight: 800; padding: 2px 5px; border-radius: 10px; }
.notif-dropdown { position: absolute; top: 40px; right: 0; width: 320px; background: white; border: 1px solid #e5ecef; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.15); z-index: 100; overflow: hidden; }
.notif-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: #f8fafb; border-bottom: 1px solid #e5ecef; }
.notif-head strong { color: #c53030; font-size: 13px; }
.notif-head > div { display:flex; align-items:center; gap:8px; }
.notif-head button { border: none; background: none; font-size: 18px; cursor: pointer; color: #7d8e99; }
.notif-head .sound-toggle { font-size:10px; border:1px solid #dce5e9; border-radius:6px; padding:5px 7px; }
.notif-empty { padding: 16px; text-align: center; font-size: 12px; color: #94a1a8; }
.notif-item { display:flex; align-items:center; gap:8px; width:100%; padding:0 12px; border-bottom: 1px solid #f0f3f4; background:#fff; }
.notif-item.unread { background:#f2faf7; }
.notif-item:last-child { border-bottom: none; }
.notif-open { flex:1; min-width:0; display:block; padding:12px 4px; border:0; background:transparent; color:inherit; text-align:left; cursor:pointer; }
.notif-open:focus-visible, .notif-delete:focus-visible { outline:2px solid #078c78; outline-offset:2px; border-radius:4px; }
.notif-open:hover .notif-title { color:#07836c; }
.notif-delete { flex:0 0 auto; border:1px solid #dce5e9; border-radius:6px; padding:5px 7px; color:#7c4650; background:#fff; font-size:10px; cursor:pointer; }
.notif-delete:hover:not(:disabled) { border-color:#c53030; color:#b8404b; }
.notif-delete:disabled { opacity:.6; cursor:wait; }
.notif-title { display:block; font-size: 12px; color: #333; margin-bottom: 4px; }
.notif-body { display:block; font-size: 12px; color: #526772; }
.notif-item time { display:block; margin-top:6px; font-size:10px; color:#8999a2; }
.notif-empty.error { color:#b8404b; }

@media (max-width: 900px) {
  .sidebar { width: 190px; }
  .main { padding: 0 20px 30px; }
}
@media (max-width: 640px) {
  .app-shell { display: block; }
  .sidebar { width: 100%; padding: 12px; }
  .side-label, .sidebar-bottom, .role-chip { display: none; }
  .nav-item { display: inline-flex; width: auto; padding: 9px 10px; margin: 0 2px; }
  .main { padding: 0 13px 25px; }
  .top-right span:not(.status-dot) { display: none; }
}
</style>
