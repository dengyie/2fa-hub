<script setup>
// 自由拖拽网格：基于 Pointer Events + WAAPI FLIP 物理重排 + 速度动态倾角 + 磁吸液体玻璃占位槽
import { ref, watch, nextTick, onBeforeUnmount } from 'vue';
import OtpCard from './OtpCard.vue';
import UiIcon from './ui/UiIcon.vue';
import LiquidGlass from './ui/LiquidGlass.vue';

const props = defineProps({
  entries: { type: Array, required: true },
  now: { type: Number, required: true },
  onHotpUse: { type: Function, default: null },
  disabled: { type: Boolean, default: false },
  saving: { type: Boolean, default: false },
});

const emit = defineEmits(['reorder', 'move', 'edit', 'delete', 'toast', 'qr']);

const gridRef = ref(null);
const localList = ref([...props.entries]);

// 拖拽状态
const draggingId = ref(null);
const justDroppedId = ref(null);
const dragMeta = ref({ width: 0, height: 0, offsetX: 0, offsetY: 0 });
const dragHintVisible = ref(false);

const slotRefs = ref({});
const floatRefs = ref({});
const cardRefs = ref({});

let initialOrder = [];
let pending = null;
let lastX = 0;
let lastY = 0;
let smoothVx = 0;
let currentTilt = 0;
let rafId = 0;
let swapCooldownUntil = 0;
let justDroppedTimer = 0;
let suppressClickCleanup = null;

function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

// 非拖拽态下与外部 entries 保持同步
watch(
  () => props.entries,
  (next) => {
    if (draggingId.value !== null) return;
    localList.value = [...next];
  },
  { immediate: true },
);

function setSlotRef(id, el) {
  if (el) slotRefs.value[id] = el;
  else delete slotRefs.value[id];
}

function setFloatRef(id, el) {
  if (el) floatRefs.value[id] = el;
  else delete floatRefs.value[id];
}

function setCardRef(id, el) {
  if (el) cardRefs.value[id] = el;
  else delete cardRefs.value[id];
}

function copyEntry(id) {
  const comp = cardRefs.value[id];
  if (comp?.copy) comp.copy();
}

defineExpose({ copyEntry });

function installClickSuppressor() {
  const handler = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  window.addEventListener('click', handler, { capture: true, once: true });
  const timer = setTimeout(() => {
    window.removeEventListener('click', handler, { capture: true });
  }, 120);
  suppressClickCleanup = () => {
    clearTimeout(timer);
    window.removeEventListener('click', handler, { capture: true });
  };
}

function clearPending() {
  if (pending?.longPressTimer) clearTimeout(pending.longPressTimer);
  pending = null;
  detachWindowListeners();
}

function attachWindowListeners() {
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('keydown', onKeyDown);
}

function detachWindowListeners() {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerCancel);
  window.removeEventListener('keydown', onKeyDown);
}

function onPointerDown(e, entry) {
  if (props.disabled || localList.value.length <= 1) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;

  const target = e.target;
  if (target?.closest?.('[data-drag-ignore]')) return;

  const fromHandle = Boolean(target?.closest?.('[data-drag-handle]'));
  const isTouch = e.pointerType === 'touch';

  clearPending();
  lastX = e.clientX;
  lastY = e.clientY;

  pending = {
    pointerId: e.pointerId,
    entryId: entry.id,
    startX: e.clientX,
    startY: e.clientY,
    fromHandle,
    isTouch,
    longPressTimer: null,
  };

  attachWindowListeners();

  // 触屏非手柄区域：长按 210ms 激活拖拽，避免干扰正常页面上下滑动
  if (isTouch && !fromHandle) {
    pending.longPressTimer = setTimeout(() => {
      if (pending && draggingId.value === null) {
        activateDrag();
      }
    }, 210);
  }
}

async function activateDrag() {
  if (!pending) return;
  const { entryId } = pending;
  const slotEl = slotRefs.value[entryId];
  if (!slotEl) {
    clearPending();
    return;
  }

  const rect = slotEl.getBoundingClientRect();
  initialOrder = localList.value.map((x) => x.id);

  dragMeta.value = {
    width: rect.width,
    height: rect.height,
    offsetX: lastX - rect.left,
    offsetY: lastY - rect.top,
  };

  smoothVx = 0;
  currentTilt = 0;
  swapCooldownUntil = 0;
  draggingId.value = entryId;
  dragHintVisible.value = true;

  if (typeof navigator !== 'undefined' && navigator.vibrate) {
    try { navigator.vibrate(14); } catch {}
  }
  if (typeof window !== 'undefined' && window.getSelection) {
    try { window.getSelection()?.removeAllRanges(); } catch {}
  }

  document.documentElement.classList.add('dragging-2fa-card');

  await nextTick();
  updateFloatingTransform(rect.left, rect.top, 0);
  startDragLoop();
}

function updateFloatingTransform(x, y, tiltDeg) {
  const el = floatRefs.value[draggingId.value];
  if (!el) return;
  const scale = prefersReducedMotion() ? 1.01 : 1.035;
  const tilt = prefersReducedMotion() ? 0 : tiltDeg;
  el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) scale(${scale}) rotate(${tilt.toFixed(2)}deg)`;
}

function startDragLoop() {
  cancelAnimationFrame(rafId);
  let prevX = lastX;

  const tick = () => {
    if (draggingId.value === null) return;

    const dx = lastX - prevX;
    prevX = lastX;
    smoothVx = smoothVx * 0.72 + dx * 0.28;
    // 静止时倾角平滑回正
    if (Math.abs(dx) < 0.2) smoothVx *= 0.86;
    currentTilt = Math.max(-4.2, Math.min(4.2, smoothVx * 0.36));

    // 靠近视口上下边缘时自动平滑滚动
    const edgeZone = 88;
    const vh = window.innerHeight;
    let scrollDelta = 0;
    if (lastY < edgeZone) {
      scrollDelta = -Math.ceil(((edgeZone - lastY) / edgeZone) * 14);
    } else if (lastY > vh - edgeZone) {
      scrollDelta = Math.ceil(((lastY - (vh - edgeZone)) / edgeZone) * 14);
    }
    if (scrollDelta !== 0) {
      window.scrollBy(0, scrollDelta);
    }

    const x = lastX - dragMeta.value.offsetX;
    const y = lastY - dragMeta.value.offsetY;
    updateFloatingTransform(x, y, currentTilt);

    checkReorder(lastX, lastY);
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

async function checkReorder(clientX, clientY) {
  if (draggingId.value === null) return;
  const nowTs = performance.now();
  if (nowTs < swapCooldownUntil) return;

  const currentIdx = localList.value.findIndex((x) => x.id === draggingId.value);
  if (currentIdx === -1) return;

  let targetIdx = -1;
  for (let i = 0; i < localList.value.length; i++) {
    if (i === currentIdx) continue;
    const el = slotRefs.value[localList.value[i].id];
    if (!el) continue;
    const r = el.getBoundingClientRect();
    // 略微内缩热区（6%），避免跨缝隙瞬间来回抖动
    const padX = r.width * 0.06;
    const padY = r.height * 0.06;
    if (
      clientX >= r.left + padX &&
      clientX <= r.right - padX &&
      clientY >= r.top + padY &&
      clientY <= r.bottom - padY
    ) {
      targetIdx = i;
      break;
    }
  }

  if (targetIdx === -1 || targetIdx === currentIdx) return;

  await applyReorderWithFlip(currentIdx, targetIdx);
}

async function applyReorderWithFlip(fromIdx, toIdx) {
  swapCooldownUntil = performance.now() + 145;

  // FLIP 1: 在数据重排前记录非拖拽卡片当前屏幕视觉坐标
  const prevRects = new Map();
  for (const item of localList.value) {
    if (item.id === draggingId.value) continue;
    const el = slotRefs.value[item.id];
    if (el) prevRects.set(item.id, el.getBoundingClientRect());
  }

  // FLIP 2: 原地重排 localList
  const next = [...localList.value];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  localList.value = next;

  if (typeof navigator !== 'undefined' && navigator.vibrate) {
    try { navigator.vibrate(6); } catch {}
  }

  // FLIP 3: 等待 DOM 布局更新，计算位移差并执行 GPU FLIP 滑移
  await nextTick();
  if (prefersReducedMotion()) return;

  for (const item of localList.value) {
    if (item.id === draggingId.value) continue;
    const el = slotRefs.value[item.id];
    const prev = prevRects.get(item.id);
    if (!el || !prev) continue;

    el.getAnimations?.().forEach((anim) => anim.cancel());
    const curr = el.getBoundingClientRect();
    const dx = prev.left - curr.left;
    const dy = prev.top - curr.top;

    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      el.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        {
          duration: 320,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        },
      );
    }
  }
}

function onPointerMove(e) {
  if (!pending || e.pointerId !== pending.pointerId) return;

  lastX = e.clientX;
  lastY = e.clientY;

  if (draggingId.value !== null) {
    if (e.cancelable) e.preventDefault();
    return;
  }

  const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);

  // 触屏非手柄区域若发生滑动，则立即取消长按，把滚动权还给浏览器
  if (pending.isTouch && !pending.fromHandle) {
    if (dist > 8) {
      clearPending();
    }
    return;
  }

  const threshold = pending.fromHandle ? 3 : 7;
  if (dist >= threshold) {
    if (e.cancelable) e.preventDefault();
    activateDrag();
  }
}

function onPointerUp(e) {
  if (!pending || e.pointerId !== pending.pointerId) return;
  if (draggingId.value !== null) {
    installClickSuppressor();
    finishDrag(false);
  } else {
    clearPending();
  }
}

function onPointerCancel(e) {
  if (!pending || e.pointerId !== pending.pointerId) return;
  if (draggingId.value !== null) {
    finishDrag(true);
  } else {
    clearPending();
  }
}

function onKeyDown(e) {
  if (e.key === 'Escape' && draggingId.value !== null) {
    e.preventDefault();
    e.stopPropagation();
    finishDrag(true);
  }
}

async function finishDrag(cancelled) {
  cancelAnimationFrame(rafId);
  clearPending();
  document.documentElement.classList.remove('dragging-2fa-card');
  dragHintVisible.value = false;

  const activeId = draggingId.value;
  if (activeId === null) return;

  const floatEl = floatRefs.value[activeId];
  const fromRect = floatEl ? floatEl.getBoundingClientRect() : null;
  const settleTilt = currentTilt;

  // 取消时带 FLIP 动画恢复初始顺序
  if (cancelled && initialOrder.length === localList.value.length) {
    const prevRects = new Map();
    for (const item of localList.value) {
      if (item.id === activeId) continue;
      const el = slotRefs.value[item.id];
      if (el) prevRects.set(item.id, el.getBoundingClientRect());
    }
    const mapById = new Map(localList.value.map((x) => [x.id, x]));
    localList.value = initialOrder.map((id) => mapById.get(id)).filter(Boolean);
    await nextTick();
    if (!prefersReducedMotion()) {
      for (const item of localList.value) {
        if (item.id === activeId) continue;
        const el = slotRefs.value[item.id];
        const prev = prevRects.get(item.id);
        if (!el || !prev) continue;
        el.getAnimations?.().forEach((anim) => anim.cancel());
        const curr = el.getBoundingClientRect();
        const dx = prev.left - curr.left;
        const dy = prev.top - curr.top;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          el.animate(
            [
              { transform: `translate3d(${dx}px, ${dy}px, 0)` },
              { transform: 'translate3d(0, 0, 0)' },
            ],
            { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          );
        }
      }
    }
  }

  draggingId.value = null;

  await nextTick();

  // 弹性落位回弹动画：从悬空坐标丝滑落入目标网格槽
  const targetEl = slotRefs.value[activeId];
  if (targetEl && fromRect && !prefersReducedMotion()) {
    const toRect = targetEl.getBoundingClientRect();
    const dx = fromRect.left - toRect.left;
    const dy = fromRect.top - toRect.top;
    targetEl.getAnimations?.().forEach((anim) => anim.cancel());
    targetEl.animate(
      [
        {
          transform: `translate3d(${dx}px, ${dy}px, 0) scale(1.035) rotate(${settleTilt.toFixed(2)}deg)`,
          zIndex: '40',
        },
        {
          transform: 'translate3d(0, 0, 0) scale(1) rotate(0deg)',
          zIndex: '40',
        },
      ],
      {
        duration: 310,
        easing: 'cubic-bezier(0.2, 1.14, 0.32, 1)',
      },
    );
  }

  // 落位高光反馈
  justDroppedId.value = activeId;
  clearTimeout(justDroppedTimer);
  justDroppedTimer = setTimeout(() => {
    if (justDroppedId.value === activeId) justDroppedId.value = null;
  }, 650);

  if (!cancelled) {
    const finalOrder = localList.value.map((x) => x.id);
    const changed = finalOrder.some((id, idx) => id !== initialOrder[idx]);
    if (changed) {
      emit('reorder', [...localList.value]);
    }
  }
}

onBeforeUnmount(() => {
  cancelAnimationFrame(rafId);
  clearPending();
  suppressClickCleanup?.();
  clearTimeout(justDroppedTimer);
  document.documentElement.classList.remove('dragging-2fa-card');
});
</script>

<template>
  <div ref="gridRef" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 sm:gap-5 relative">
    <div
      v-for="e in localList"
      :key="e.id"
      :ref="(el) => setSlotRef(e.id, el)"
      class="relative rounded-2xl sm:rounded-3xl"
      :style="draggingId === e.id ? { minHeight: dragMeta.height + 'px' } : undefined"
      @pointerdown="onPointerDown($event, e)"
    >
      <!-- 拖拽时的磁吸液体玻璃目标占位槽 -->
      <div
        v-if="draggingId === e.id"
        aria-hidden="true"
        class="h-full w-full rounded-2xl sm:rounded-3xl border-2 border-dashed border-blue-500/45 dark:border-blue-400/45 bg-blue-500/[0.06] dark:bg-blue-400/[0.08] backdrop-blur-sm shadow-[inset_0_0_28px_rgba(59,130,246,0.12)] flex flex-col items-center justify-center gap-1.5 transition-all duration-200 select-none"
        :style="{ height: dragMeta.height + 'px' }"
      >
        <div class="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center">
          <UiIcon name="layers" size="16" />
        </div>
        <span class="text-xs font-semibold text-blue-600/80 dark:text-blue-300/80">放置到此位置</span>
      </div>

      <!-- 卡片本体：拖拽时提升为 fixed 浮层跟随指针，不卸载组件以保留倒计时与状态 -->
      <div
        :ref="(el) => setFloatRef(e.id, el)"
        :class="draggingId === e.id
          ? 'fixed top-0 left-0 z-50 pointer-events-none will-change-transform'
          : 'h-full transition-opacity duration-200 ' + (draggingId !== null ? 'opacity-90' : '')"
        :style="draggingId === e.id
          ? { width: dragMeta.width + 'px', height: dragMeta.height + 'px' }
          : undefined"
      >
        <OtpCard
          :ref="(el) => setCardRef(e.id, el)"
          :entry="e"
          :now="now"
          :on-hotp-use="onHotpUse"
          :is-dragging="draggingId === e.id"
          :is-just-dropped="justDroppedId === e.id"
          :draggable-enabled="!disabled && localList.length > 1"
          @edit="emit('edit', $event)"
          @delete="emit('delete', $event)"
          @toast="(m, err) => emit('toast', m, err)"
          @move="(d) => emit('move', e, d)"
          @qr="emit('qr', $event)"
        />
      </div>
    </div>
  </div>

  <!-- 拖拽中底部悬浮 Liquid Glass 交互提示胶囊 -->
  <Transition
    enter-active-class="transition duration-200 ease-out"
    enter-from-class="opacity-0 translate-y-3 scale-95"
    enter-to-class="opacity-100 translate-y-0 scale-100"
    leave-active-class="transition duration-150 ease-in"
    leave-from-class="opacity-100 translate-y-0 scale-100"
    leave-to-class="opacity-0 translate-y-2 scale-95"
  >
    <div
      v-if="dragHintVisible"
      class="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 pointer-events-none"
    >
      <LiquidGlass
        variant="capsule"
        intensity="thick"
        :interactive="false"
        className="px-4 py-2 border border-blue-500/30 bg-white/90 dark:bg-zinc-900/90 shadow-2xl text-xs font-medium text-zinc-700 dark:text-zinc-200 flex items-center gap-2.5"
      >
        <span class="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
        <span>自由拖拽调整卡片顺序 · 松手即自动保存</span>
        <kbd class="hidden sm:inline-flex px-1.5 py-0.5 text-[10px] font-mono rounded bg-black/5 dark:bg-white/10 border border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400">
          ESC 取消
        </kbd>
      </LiquidGlass>
    </div>
  </Transition>
</template>
