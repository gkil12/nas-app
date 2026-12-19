(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const PHOTOS = [
    { label: '草帽女孩', file: 'IMG_2048.HEIC', size: '2.4 MB' },
    { label: '白帆船', file: 'IMG_2049.HEIC', size: '1.8 MB' },
    { label: '沙堡', file: 'IMG_2050.HEIC', size: '2.1 MB' },
    { label: '海边日落', file: 'IMG_2051.HEIC', size: '3.2 MB' },
    { label: '海滩上的家庭', file: 'IMG_2052.HEIC', size: '2.7 MB' },
    { label: '泳圈女孩', file: 'IMG_2053.HEIC', size: '1.5 MB' },
    { label: '草莓甜品', file: 'IMG_2054.HEIC', size: '1.1 MB' },
    { label: '浅滩上的孩子', file: 'IMG_2055.HEIC', size: '2.0 MB' },
    { label: '棕榈树下的家庭', file: 'IMG_2056.HEIC', size: '2.3 MB' }
  ];

  const SCENES = {
    launch: {
      kicker: 'MOTION STUDY · LAUNCH',
      title: '把启动，做成一次回家的仪式',
      lead: '拾光图标在柔光里醒来，沿一条轻盈的弧线找到家里的 NAS——从此，每一段回忆都有了归处。',
      replay: '重播启动'
    },
    upload: {
      kicker: 'MOTION STUDY · BACKUP',
      title: '让照片，轻轻飞回家庭 NAS',
      lead: '挑几张旧时光，看它们沿一条柔和的弧线飞进家里那台安静运转的 NAS。先在屏幕里点选照片，再点底部按钮开始备份。',
      replay: '播放上传动效'
    },
    micro: {
      kicker: 'MOTION STUDY · MICRO',
      title: '把细节，调成让人安心的节奏',
      lead: '从 Dock 的弹性透镜到同步按钮的水波与骨架屏——点一点右侧屏幕里的控件，亲手感受节奏，每一触都有回应。',
      replay: '播放同步动效'
    }
  };

  const TIMELINES = {
    launch: [
      { label: '点亮图标', desc: '品牌标识轻弹入场 · 光环呼吸扩散' },
      { label: '连接家庭 NAS', desc: 'NAS 灯亮起 · 数据粒子沿弧线流动' },
      { label: '抵达首页', desc: '内容错峰上浮 · 数字与状态轻量回应' }
    ],
    upload: [
      { label: '挑选回忆', desc: '点选照片 · 选择圈回弹并计数' },
      { label: '飞向家庭 NAS', desc: '照片沿弧线飞入 · 进度环平滑推进' },
      { label: '安全抵达', desc: '勾选描线绘制 · 徽章与彩纸轻放' }
    ],
    micro: [
      { label: 'Dock 透镜', desc: '点击底部图标 · 高光弹性跟随' },
      { label: '软开关与分段', desc: '240ms 回弹 · 280ms 指示块滑动' },
      { label: '同步按钮', desc: '按下水波 · 1.6s 骨架加载 → 完成' }
    ]
  };

  const state = {
    scene: 'launch',
    screen: 'boot',
    reduced: false,
    selected: new Set([0, 4, 6]),
    timelineStep: 0,
    microStep: 0,
    launchSeq: 0,
    uploadSeq: 0,
    syncSeq: 0,
    uploadRaf: 0,
    countRaf: 0,
    uploadStart: 0,
    uploadDuration: 0,
    lastFileIndex: -1,
    uploadStage: 'pick',
    timers: { sync: 0, toast: 0 }
  };

  const screens = $$('.screen');
  const sceneTabs = $$('.scene-tab');
  const timelineEl = $('#timeline');
  const panelKicker = $('#panelKicker');
  const panelTitle = $('#panelTitle');
  const panelLead = $('#panelLead');
  const replayBtn = $('#replayBtn');
  const replayLabel = $('#replayLabel');
  const reduceCheckbox = $('#reduceMotion');
  const statusLive = $('#statusLive');
  const nextBtn = $('#nextBtn');
  const pickCountText = $('#pickCountText');
  const pickCount = $('#pickCount');
  const selectedCount = $('#selectedCount');
  const photoBtns = $$('.photo', $('#photoGrid'));
  const progressEl = $('#progress');
  const transferVisual = $('#transferVisual');
  const queuePercent = $('#queuePercent');
  const queueBar = $('#queueBar');
  const queueThumb = $('#queueThumb');
  const queueFileTitle = $('#queueFileTitle');
  const queueMeta = $('#queueMeta');
  const queueSubtitle = $('#queueSubtitle');
  const successSubtitle = $('#successSubtitle');
  const successCount = $('#successCount');
  const successPhotos = [$('#successPhotoA'), $('#successPhotoB'), $('#successPhotoC')];
  const flyItems = $$('#flyStage .fly');
  const miniDock = $('#miniDock');
  const dockButtons = $$('button[data-dock]', miniDock);
  const segmented = $('#segmented');
  const segButtons = $$('button[data-seg]', segmented);
  const syncBtn = $('#syncBtn');
  const syncCard = $('#syncCard');
  const syncLabel = $('#syncLabel');
  const syncStatus = $('#syncStatus');
  const microToast = $('#microToast');
  const microLive = $('#microLive');
  const toggleButtons = $$('.ui-toggle');

  /* ───────── 基础播放器 ───────── */
  const announce = (message) => {
    if (!statusLive) return;
    statusLive.textContent = '';
    window.setTimeout(() => { statusLive.textContent = message; }, 40);
  };

  const updateClock = () => {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    $('#statusTime').textContent = `${hh}:${mm}`;
  };
  updateClock();
  window.setInterval(updateClock, 30000);

  const selectTab = (scene) => {
    sceneTabs.forEach((tab) => {
      const on = tab.dataset.scene === scene;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    });
  };

  const applySceneCopy = () => {
    const copy = SCENES[state.scene];
    panelKicker.textContent = copy.kicker;
    panelTitle.textContent = copy.title;
    panelLead.textContent = copy.lead;
    replayLabel.textContent = copy.replay;
  };

  const showScreen = (name) => {
    state.screen = name;
    screens.forEach((screen) => {
      const on = screen.dataset.screen === name;
      screen.classList.toggle('is-active', on);
      screen.setAttribute('aria-hidden', String(!on));
      // 让非当前屏中的控件退出键盘顺序，避免 Tab 进入屏幕外的隐藏按钮
      if ('inert' in screen) screen.inert = !on;
    });
  };

  const renderTimeline = (scene = state.scene, current = state.timelineStep) => {
    const steps = TIMELINES[scene];
    timelineEl.replaceChildren();
    steps.forEach((step, index) => {
      const li = document.createElement('li');
      li.className = 'step' + (index < current ? ' done' : '') + (index === current ? ' current' : '');
      if (index === current) li.setAttribute('aria-current', 'step');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('span');
      const b = document.createElement('b');
      b.textContent = step.label;
      const small = document.createElement('small');
      small.textContent = step.desc;
      copy.append(b, small);
      li.append(dot, copy);
      timelineEl.append(li);
    });
  };

  const stopRafs = () => {
    cancelAnimationFrame(state.uploadRaf);
    cancelAnimationFrame(state.countRaf);
    state.uploadRaf = 0;
    state.countRaf = 0;
  };

  /* ───────── 启动场景 ───────── */
  const animateCounts = () => {
    cancelAnimationFrame(state.countRaf);
    const nodes = $$('[data-count]', $('#phoneScreen'));
    const seq = state.launchSeq;
    const reduce = state.reduced;
    const duration = reduce ? 1 : 1150;
    const start = performance.now();
    const frame = (now) => {
      if (seq !== state.launchSeq || state.scene !== 'launch' || state.screen !== 'home') return;
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      nodes.forEach((node) => {
        const target = Number(node.dataset.count);
        const value = Math.round(target * eased);
        node.textContent = node.dataset.format === 'comma' ? value.toLocaleString('en-US') : String(value);
      });
      if (t < 1) state.countRaf = requestAnimationFrame(frame);
    };
    state.countRaf = requestAnimationFrame(frame);
  };

  const playLaunch = () => {
    state.scene = 'launch';
    state.launchSeq += 1;
    const seq = state.launchSeq;
    cancelAnimationFrame(state.countRaf);
    state.timelineStep = 0;
    renderTimeline('launch', 0);
    showScreen('boot');
    announce('启动开始');

    const connectAt = state.reduced ? 450 : 1750;
    const homeAt = state.reduced ? 1050 : 4200;

    window.setTimeout(() => {
      if (seq !== state.launchSeq || state.scene !== 'launch') return;
      state.timelineStep = 1;
      renderTimeline('launch', 1);
      showScreen('connect');
      announce('正在连接家庭 NAS');
    }, connectAt);

    window.setTimeout(() => {
      if (seq !== state.launchSeq || state.scene !== 'launch') return;
      state.timelineStep = 2;
      renderTimeline('launch', 2);
      showScreen('home');
      animateCounts();
      announce('已抵达首页，家庭 NAS 在线');
    }, homeAt);
  };

  /* ───────── 上传场景 ───────── */
  const selectedIndices = () => Array.from(state.selected).sort((a, b) => a - b);

  const updateSelectionUI = (pop = false) => {
    const n = state.selected.size;
    selectedCount.textContent = String(n);
    pickCount.textContent = n ? String(n) : '';
    pickCountText.textContent = n ? '选好了，传往家庭 NAS' : '至少选一张照片';
    nextBtn.disabled = n === 0 || state.uploadStage === 'upload';
    nextBtn.setAttribute('aria-label', n ? `选好了，将 ${n} 张照片传往家庭 NAS` : '请先选择至少一张照片');

    photoBtns.forEach((btn) => {
      const index = Number(btn.dataset.photo);
      const on = state.selected.has(index);
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.setAttribute('aria-label', `${PHOTOS[index].label}，${on ? '已选中' : '未选中'}`);
    });

    if (pop && !nextBtn.disabled) {
      nextBtn.classList.remove('is-pop');
      void nextBtn.offsetWidth;
      nextBtn.classList.add('is-pop');
    }
  };

  const restartFlyAnimations = () => {
    flyItems.forEach((el) => {
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = '';
      el.style.animationDelay = el.dataset.delay || '0s';
    });
  };

  const updateUploadProgress = (value, raw = value / 100) => {
    const safe = Math.max(0, Math.min(100, Math.round(value)));
    progressEl.textContent = String(safe);
    queuePercent.textContent = `${safe}%`;
    queueBar.style.width = `${safe}%`;
    transferVisual.style.setProperty('--p', String(safe));

    const picked = selectedIndices();
    if (!picked.length) return;

    if (state.uploadStage === 'upload') {
      queueSubtitle.textContent = safe >= 100 ? '最后一张，已经收好了' : `正在把 ${picked.length} 张照片收进家庭 NAS`;
      const index = Math.min(picked.length - 1, Math.floor(Math.max(0, Math.min(0.9999, raw)) * picked.length));
      if (index !== state.lastFileIndex) {
        state.lastFileIndex = index;
        const photoIndex = picked[index];
        const meta = PHOTOS[photoIndex];
        queueThumb.className = `queue-thumb p${photoIndex}`;
        queueFileTitle.textContent = meta.file;
        queueMeta.textContent = `${meta.size} · 原图备份`;
      }
    }
  };

  const resetUpload = () => {
    state.uploadSeq += 1;
    cancelAnimationFrame(state.uploadRaf);
    state.uploadRaf = 0;
    state.uploadStage = 'pick';
    state.selected = new Set([0, 4, 6]);
    state.lastFileIndex = -1;
    state.timelineStep = 0;
    updateUploadProgress(0);
    queueSubtitle.textContent = '正在把 3 张照片收进家庭 NAS';
    queueMeta.textContent = '2.4 MB · 原图备份';
    queueThumb.className = 'queue-thumb p0';
    queueFileTitle.textContent = PHOTOS[0].file;
    updateSelectionUI(false);
    renderTimeline('upload', 0);
    showScreen('gallery');
    announce('请选择要备份的照片');
  };

  const finishUpload = (seq) => {
    if (seq !== state.uploadSeq) return;
    updateUploadProgress(100, 1);
    state.uploadStage = 'success';
    state.timelineStep = 2;
    queueSubtitle.textContent = '已安全存入家庭 NAS';
    renderTimeline('upload', 2);

    const picked = selectedIndices();
    const n = picked.length;
    successCount.textContent = `${n} 张已备份`;
    successSubtitle.textContent = n === 1
      ? '这张照片已收好，随时可以在家庭相册里翻看'
      : `${n} 张照片已收好，随时可以在家庭相册里翻看`;
    successPhotos.forEach((node, idx) => {
      const photoIndex = picked[Math.min(idx, n - 1)];
      node.className = `art-photo ${['a', 'b', 'c'][idx]} p${photoIndex}`;
    });
    updateSelectionUI(false);
    showScreen('success');
    announce(`备份完成，${n} 张照片已安全存入家庭 NAS`);
  };

  const startUpload = () => {
    if (state.selected.size === 0) return;
    state.uploadSeq += 1;
    const seq = state.uploadSeq;
    cancelAnimationFrame(state.uploadRaf);
    state.uploadRaf = 0;
    state.uploadStage = 'upload';
    state.lastFileIndex = -1;
    state.timelineStep = 1;
    renderTimeline('upload', 1);
    showScreen('queue');
    updateUploadProgress(0, 0);
    updateSelectionUI(false);
    restartFlyAnimations();
    announce(`开始备份 ${state.selected.size} 张照片到家庭 NAS`);

    const duration = state.reduced ? 700 : 5200;
    const start = performance.now();
    state.uploadStart = start;
    state.uploadDuration = duration;

    const frame = (now) => {
      if (seq !== state.uploadSeq || state.uploadStage !== 'upload') return;
      const raw = Math.min(1, (now - start) / duration);
      // easeInOutQuad：启动柔、后段收，像真实的备份进度
      const eased = raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2;
      updateUploadProgress(Math.floor(eased * 100), raw);
      if (raw < 1) {
        state.uploadRaf = requestAnimationFrame(frame);
      } else {
        state.uploadRaf = 0;
        finishUpload(seq);
      }
    };
    state.uploadRaf = requestAnimationFrame(frame);
  };

  /* ───────── 微交互 ───────── */
  const advanceMicro = (step) => {
    if (state.scene !== 'micro') return;
    if (step > state.microStep) {
      state.microStep = step;
      state.timelineStep = step;
      renderTimeline('micro', step);
    }
  };

  const resetSyncUI = () => {
    window.clearTimeout(state.timers.sync);
    window.clearTimeout(state.timers.toast);
    state.timers.sync = 0;
    state.timers.toast = 0;
    syncBtn.disabled = false;
    syncBtn.classList.remove('is-busy', 'is-done', 'rippling');
    syncCard.classList.remove('is-loading', 'is-pop');
    microToast.classList.remove('is-show');
    syncLabel.textContent = '立即同步';
    syncStatus.textContent = '点击按钮，试试一次轻盈的同步';
  };

  const triggerSync = () => {
    if (syncBtn.disabled) return;
    state.syncSeq += 1;
    const seq = state.syncSeq;
    window.clearTimeout(state.timers.sync);
    window.clearTimeout(state.timers.toast);
    syncBtn.disabled = true;
    syncBtn.classList.remove('is-done', 'rippling');
    void syncBtn.offsetWidth;
    syncBtn.classList.add('is-busy', 'rippling');
    syncCard.classList.remove('is-pop');
    syncCard.classList.add('is-loading');
    syncLabel.textContent = '正在同步…';
    syncStatus.textContent = '正在连接家庭 NAS，整理 3 张回忆…';
    microToast.classList.remove('is-show');
    advanceMicro(1);
    announce('正在同步 3 张回忆到家庭 NAS');

    state.timers.sync = window.setTimeout(() => {
      if (seq !== state.syncSeq || state.scene !== 'micro') return;
      syncBtn.classList.remove('is-busy', 'rippling');
      syncBtn.classList.add('is-done');
      syncCard.classList.remove('is-loading');
      syncCard.classList.add('is-pop');
      syncLabel.textContent = '同步完成';
      syncStatus.textContent = '3 张回忆已安全同步到家庭 NAS';
      microToast.classList.add('is-show');
      advanceMicro(2);
      announce('同步完成，3 张回忆已安全同步到家庭 NAS');

      state.timers.toast = window.setTimeout(() => {
        if (seq !== state.syncSeq || state.scene !== 'micro') return;
        resetSyncUI();
      }, state.reduced ? 1700 : 2800);
    }, state.reduced ? 450 : 1600);
  };

  /* ───────── 场景切换与重播 ───────── */
  const goScene = (scene) => {
    if (!SCENES[scene]) return;
    state.launchSeq += 1;
    state.uploadSeq += 1;
    state.syncSeq += 1;
    stopRafs();
    resetSyncUI();
    state.scene = scene;
    state.uploadStage = 'pick';
    selectTab(scene);
    applySceneCopy();

    if (scene === 'launch') {
      playLaunch();
    } else if (scene === 'upload') {
      resetUpload();
    } else {
      state.microStep = 0;
      state.timelineStep = 0;
      renderTimeline('micro', 0);
      showScreen('micro');
      announce('打开微交互试验场');
    }
  };

  const replayCurrent = () => {
    if (state.scene === 'launch') {
      playLaunch();
    } else if (state.scene === 'upload') {
      if (state.selected.size === 0) {
        state.selected = new Set([0, 4, 6]);
        updateSelectionUI(false);
      }
      startUpload();
    } else {
      const seqBefore = state.syncSeq;
      resetSyncUI();
      state.syncSeq = Math.max(state.syncSeq, seqBefore);
      triggerSync();
    }
  };

  /* ───────── 事件绑定 ───────── */
  sceneTabs.forEach((tab) => {
    tab.addEventListener('click', () => goScene(tab.dataset.scene));
    tab.addEventListener('keydown', (event) => {
      const current = sceneTabs.indexOf(tab);
      const len = sceneTabs.length;
      let next = -1;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (current + 1) % len;
      if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (current - 1 + len) % len;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = len - 1;
      if (next < 0) return;
      event.preventDefault();
      sceneTabs[next].focus();
      goScene(sceneTabs[next].dataset.scene);
    });
  });

  replayBtn.addEventListener('click', () => {
    replayBtn.classList.remove('is-spinning');
    void replayBtn.offsetWidth;
    replayBtn.classList.add('is-spinning');
    window.setTimeout(() => replayBtn.classList.remove('is-spinning'), 520);
    replayCurrent();
  });

  photoBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.scene !== 'upload' || state.screen !== 'gallery') return;
      const index = Number(btn.dataset.photo);
      if (state.selected.has(index)) {
        state.selected.delete(index);
        btn.classList.remove('just-picked');
      } else {
        state.selected.add(index);
        btn.classList.remove('just-picked');
        void btn.offsetWidth;
        btn.classList.add('just-picked');
        window.setTimeout(() => btn.classList.remove('just-picked'), 540);
      }
      updateSelectionUI(true);
      announce(`已选择 ${state.selected.size} 张照片`);
    });
  });

  nextBtn.addEventListener('click', () => {
    if (state.scene === 'upload' && state.uploadStage === 'pick' && state.selected.size > 0) startUpload();
  });

  dockButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const index = Number(btn.dataset.dock);
      miniDock.style.setProperty('--dock-index', String(index));
      dockButtons.forEach((item, i) => {
        const on = i === index;
        item.classList.toggle('is-active', on);
        item.setAttribute('aria-pressed', String(on));
      });
      const message = `已切换到${btn.textContent.trim()}`;
      microLive.textContent = message;
      advanceMicro(0);
    });
  });

  toggleButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const on = btn.getAttribute('aria-checked') !== 'true';
      btn.setAttribute('aria-checked', String(on));
      const name = btn.dataset.toggle || '开关';
      const message = `${name}${on ? '已开启' : '已关闭'}`;
      microLive.textContent = message;
      announce(message);
      advanceMicro(1);
    });
  });

  segButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const index = Number(btn.dataset.seg);
      segmented.style.setProperty('--seg-index', String(index));
      segButtons.forEach((item, i) => {
        const on = i === index;
        item.classList.toggle('is-active', on);
        item.setAttribute('aria-pressed', String(on));
      });
      const message = `备份画质：${btn.textContent.trim()}`;
      microLive.textContent = message;
      announce(message);
      advanceMicro(1);
    });
  });

  syncBtn.addEventListener('click', triggerSync);

  /* ───────── 减弱动效 ───────── */
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const applyReduced = (value) => {
    state.reduced = Boolean(value);
    document.documentElement.classList.toggle('reduced', state.reduced);
    reduceCheckbox.checked = state.reduced;
  };
  applyReduced(motionQuery.matches);
  reduceCheckbox.addEventListener('change', () => {
    applyReduced(reduceCheckbox.checked);
    announce(state.reduced ? '已开启减弱动效' : '已关闭减弱动效');
  });
  if (typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', (event) => {
      if (!reduceCheckbox.dataset.userSet) applyReduced(event.matches);
    });
  }
  reduceCheckbox.addEventListener('change', () => { reduceCheckbox.dataset.userSet = 'true'; });

  /* ───────── 自动化调试入口（不影响正常界面） ───────── */
  const jump = (screenName) => {
    const launchScreens = ['boot', 'connect', 'home'];
    const uploadScreens = ['gallery', 'queue', 'success'];
    if (launchScreens.includes(screenName)) {
      state.launchSeq += 1;
      state.uploadSeq += 1;
      state.syncSeq += 1;
      stopRafs();
      resetSyncUI();
      state.scene = 'launch';
      state.uploadStage = 'pick';
      selectTab('launch');
      applySceneCopy();
      state.timelineStep = launchScreens.indexOf(screenName);
      renderTimeline('launch', state.timelineStep);
      showScreen(screenName);
      if (screenName === 'home') animateCounts();
    } else if (uploadScreens.includes(screenName)) {
      state.launchSeq += 1;
      state.uploadSeq += 1;
      state.syncSeq += 1;
      stopRafs();
      resetSyncUI();
      state.scene = 'upload';
      state.uploadStage = screenName === 'queue' ? 'upload' : screenName === 'success' ? 'success' : 'pick';
      selectTab('upload');
      applySceneCopy();
      if (screenName === 'gallery') {
        resetUpload();
      } else if (screenName === 'queue') {
        state.selected = new Set([0, 4, 6]);
        state.lastFileIndex = -1;
        state.timelineStep = 1;
        renderTimeline('upload', 1);
        updateUploadProgress(0, 0);
        showScreen('queue');
      } else {
        state.selected = new Set([0, 4, 6]);
        state.lastFileIndex = -1;
        state.timelineStep = 2;
        renderTimeline('upload', 2);
        updateUploadProgress(100, 1);
        finishUpload(state.uploadSeq);
      }
    } else if (screenName === 'micro') {
      goScene('micro');
    }
  };

  window.__shiguangDemo = { state, goScene, jump, replay: replayCurrent };

  goScene('launch');
})();
