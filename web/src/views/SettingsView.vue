<script setup>
// 账号设置：昵称资料 / 更换邮箱 / 修改密码
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { store, api } from '../store.js';
import UiIcon from '../components/ui/UiIcon.vue';
import LiquidGlass from '../components/ui/LiquidGlass.vue';

const router = useRouter();
const toast = ref('');
const toastError = ref(false);

function showToast(msg, isError = false) {
  toast.value = msg;
  toastError.value = isError;
  setTimeout(() => (toast.value = ''), 3000);
}

// ── 昵称资料 ─────────────────────────────────────────
const name = ref(store.user?.name || '');
const savingName = ref(false);
async function saveName() {
  savingName.value = true;
  try {
    const r = await api('/api/auth/update-profile', { method: 'POST', body: { name: name.value } });
    store.user = r.user;
    showToast('昵称已更新');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    savingName.value = false;
  }
}

// ── 更换邮箱 ─────────────────────────────────────────
const newEmail = ref('');
const currentPwdEmail = ref('');
const savingEmail = ref(false);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
async function changeEmail() {
  if (!EMAIL_RE.test(newEmail.value.trim())) {
    showToast('请输入合法的新邮箱地址', true);
    return;
  }
  savingEmail.value = true;
  try {
    const r = await api('/api/auth/change-email', {
      method: 'POST',
      body: { current: currentPwdEmail.value, next: newEmail.value.trim() },
    });
    store.user = r.user;
    newEmail.value = '';
    currentPwdEmail.value = '';
    showToast('邮箱已更换，其它设备已自动退出');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    savingEmail.value = false;
  }
}

// ── 修改密码 ─────────────────────────────────────────
const currentPwd = ref('');
const nextPwd = ref('');
const nextPwd2 = ref('');
const savingPwd = ref(false);
async function changePassword() {
  if (nextPwd.value !== nextPwd2.value) {
    showToast('两次输入的新密码不一致', true);
    return;
  }
  savingPwd.value = true;
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: { current: currentPwd.value, next: nextPwd.value },
    });
    currentPwd.value = '';
    nextPwd.value = '';
    nextPwd2.value = '';
    showToast('密码已修改，其它设备已自动退出');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    savingPwd.value = false;
  }
}

const inputCls = 'glass-input w-full';
const labelCls = 'block text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-1.5';
const cardCls = 'p-5 sm:p-6 mb-4 border border-white/60 dark:border-white/10 shadow-[0_8px_32px_rgba(0,0,0,0.06),inset_0_1px_1px_rgba(255,255,255,0.8)] dark:shadow-[0_12px_40px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.15)]';
</script>

<template>
  <div class="max-w-2xl mx-auto">
    <div class="my-4.5 px-1">
      <h1 class="text-xl sm:text-2xl font-extrabold tracking-tight text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
        <UiIcon name="shield" size="20" class="text-blue-600 dark:text-blue-400" />
        账号设置
      </h1>
      <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
        管理你的个人资料与登录凭证，敏感变更需验证当前密码
      </p>
    </div>

    <!-- 昵称资料 -->
    <LiquidGlass :variant="'card'" intensity="regular" :interactive="false" :className="cardCls">
      <div class="flex items-center gap-2 mb-4">
        <div class="w-8 h-8 rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center">
          <UiIcon name="edit" size="15" />
        </div>
        <h2 class="text-sm font-bold text-zinc-900 dark:text-zinc-100">个人资料</h2>
      </div>
      <form class="space-y-3.5" @submit.prevent="saveName">
        <div>
          <label :class="labelCls">用户昵称</label>
          <input v-model="name" type="text" maxlength="50" :placeholder="store.user?.email?.split('@')[0]" :class="inputCls" />
        </div>
        <div>
          <label :class="labelCls">邮箱账号（只读）</label>
          <input :value="store.user?.email" type="email" disabled :class="inputCls + ' opacity-60 cursor-not-allowed'" />
        </div>
        <button type="submit" :disabled="savingName" class="glass-btn-primary flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-50">
          <UiIcon v-if="savingName" name="loader" size="14" class="animate-spin" />
          <UiIcon v-else name="check" size="14" />
          保存资料
        </button>
      </form>
    </LiquidGlass>

    <!-- 更换邮箱 -->
    <LiquidGlass :variant="'card'" intensity="regular" :interactive="false" :className="cardCls">
      <div class="flex items-center gap-2 mb-4">
        <div class="w-8 h-8 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center">
          <UiIcon name="external-link" size="15" />
        </div>
        <h2 class="text-sm font-bold text-zinc-900 dark:text-zinc-100">更换邮箱</h2>
      </div>
      <p class="text-xs text-zinc-500 dark:text-zinc-400 mb-4 flex items-start gap-1.5">
        <UiIcon name="lock" size="13" class="mt-0.5 shrink-0 text-amber-500" />
        需验证当前密码；更换后其它设备会自动退出，需用新邮箱重新登录。
      </p>
      <form class="space-y-3.5" @submit.prevent="changeEmail">
        <div>
          <label :class="labelCls">新邮箱地址</label>
          <input v-model="newEmail" type="email" required autocomplete="email" :placeholder="`新邮箱@example.com`" :class="inputCls" />
        </div>
        <div>
          <label :class="labelCls">当前密码</label>
          <input v-model="currentPwdEmail" type="password" required autocomplete="current-password" :class="inputCls" />
        </div>
        <button type="submit" :disabled="savingEmail" class="glass-btn-primary flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-50">
          <UiIcon v-if="savingEmail" name="loader" size="14" class="animate-spin" />
          <UiIcon v-else name="check" size="14" />
          确认更换邮箱
        </button>
      </form>
    </LiquidGlass>

    <!-- 修改密码 -->
    <LiquidGlass :variant="'card'" intensity="regular" :interactive="false" :className="cardCls">
      <div class="flex items-center gap-2 mb-4">
        <div class="w-8 h-8 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
          <UiIcon name="key" size="15" />
        </div>
        <h2 class="text-sm font-bold text-zinc-900 dark:text-zinc-100">修改密码</h2>
      </div>
      <p class="text-xs text-zinc-500 dark:text-zinc-400 mb-4 flex items-start gap-1.5">
        <UiIcon name="lock" size="13" class="mt-0.5 shrink-0 text-emerald-500" />
        修改后其它设备会自动退出，当前设备保持登录。
      </p>
      <form class="space-y-3.5" @submit.prevent="changePassword">
        <div>
          <label :class="labelCls">当前密码</label>
          <input v-model="currentPwd" type="password" required autocomplete="current-password" :class="inputCls" />
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label :class="labelCls">新密码（至少 8 位）</label>
            <input v-model="nextPwd" type="password" required minlength="8" autocomplete="new-password" :class="inputCls" />
          </div>
          <div>
            <label :class="labelCls">确认新密码</label>
            <input v-model="nextPwd2" type="password" required minlength="8" autocomplete="new-password" :class="inputCls" />
          </div>
        </div>
        <button type="submit" :disabled="savingPwd" class="glass-btn-primary flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-50">
          <UiIcon v-if="savingPwd" name="loader" size="14" class="animate-spin" />
          <UiIcon v-else name="check" size="14" />
          确认修改密码
        </button>
      </form>
    </LiquidGlass>

    <!-- 浮动 Toast -->
    <LiquidGlass
      v-if="toast"
      variant="capsule"
      intensity="thick"
      :interactive="false"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 shadow-2xl border text-sm font-semibold"
      :class="toastError
        ? 'border-red-500/40 text-red-600 dark:text-red-400 bg-white/95 dark:bg-zinc-900/95'
        : 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400 bg-white/95 dark:bg-zinc-900/95'"
    >
      <span class="inline-flex items-center gap-2">
        <UiIcon :name="toastError ? 'circle-x' : 'check'" size="15" />
        {{ toast }}
      </span>
    </LiquidGlass>
  </div>
</template>
