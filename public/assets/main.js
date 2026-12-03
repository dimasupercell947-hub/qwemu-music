import { StorageAdapter } from './storage-adapter.js';
import { ApiAdapter } from './api-adapter.js';
import { AuthAdapter } from './auth-adapter.js';
import { BrowserAudioAdapter } from './audio-adapter.js';
import { fingerprintFile } from './file-fingerprint.js';
import { CloudWriteQueue } from './cloud-write-queue.js';
import { LocalLibraryAdapter } from './library-adapter.js';

const $ = selector => document.querySelector(selector);
const storage = new StorageAdapter();
const api = new ApiAdapter();
const auth = new AuthAdapter(api);
const audio = new BrowserAudioAdapter($('#audio'));
const cloudWrites = new CloudWriteQueue();
const library = new LocalLibraryAdapter();
let libraryRestorePromise = Promise.resolve();
const savedFavorites=storage.read('favorites', []);
const savedPlaylists=storage.read('playlists', []);
const savedSettings=storage.read('settings', {});
const validThemes = ['dark-red','orange-night','midnight','pure-black','light'];
function normalizeSettings(value) {
  const source=value&&typeof value==='object'&&!Array.isArray(value)?value:{};
  const volume=Number(source.volume);
  return { theme: validThemes.includes(source.theme)?source.theme:'dark-red', volume:Number.isFinite(volume)?Math.max(0,Math.min(1,volume)):0.8, reducedMotion:source.reducedMotion===true };
}
const state = {
  page: 'home', tracks: [], queueIds: [], shuffle: false, libraryReady: false, persistedTrackIds: new Set(), favorites: Array.isArray(savedFavorites)?savedFavorites.filter(value=>typeof value==='string').slice(0,5000):[],
  playlists: Array.isArray(savedPlaylists)?savedPlaylists.filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&Array.isArray(item.trackIds)).slice(0,300):[],
  settings: normalizeSettings(savedSettings), settingsRevision: 0, repeat: false,
  currentId: null, playRequestId: 0, search: '', user: null, authMode: 'login', cloudReady: false, cloudLoadId: 0, authTransition: false, activePlaylist: null, toastTimer: null,
  cloudVersions: { playlists: null, favorites: null, settings: null }, cloudConflicts: {}, bootstrapData: null, pendingSequence: 0
};
const themes = { 'dark-red': ['#0c0b0d','#b51e32','#f07832'], 'orange-night': ['#100d0a','#b84b1e','#ff9b42'], midnight: ['#090d18','#394c9c','#9b85ff'], 'pure-black': ['#000000','#b51e32','#f07832'], light: ['#f3eef0','#a51f35','#e66a27'] };
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const uid = () => globalThis.crypto?.randomUUID?.() || `track-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const formatTime = value => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? `${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}` : '0:00'; };
function toast(message) {
  const node = $('#toast'); node.textContent = message; node.classList.add('show');
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => node.classList.remove('show'), 3600);
}
function localKey(key) { return state.user ? `account.${state.user.id}.${key}` : key; }
function writeLocal(key, value) {
  try { storage.write(localKey(key), value); return true; }
  catch (error) { toast(error.message); return false; }
}
function readCloudPending() {
  const value=storage.read(localKey('pendingCloud'),{});
  return value&&typeof value==='object'&&!Array.isArray(value)?value:{};
}
function clearCloudPending(key) {
  const pending=readCloudPending();
  delete pending[key];
  try {
    if(Object.keys(pending).length)storage.write(localKey('pendingCloud'),pending);
    else storage.remove(localKey('pendingCloud'));
  } catch(error) { toast(`Не удалось очистить очередь синхронизации: ${error.message}`); }
}
function normalizeCloudValue(key,value) {
  if(key==='playlists') {
    return Array.isArray(value)?value.filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&Array.isArray(item.trackIds)).slice(0,300):[];
  }
  if(key==='favorites') {
    return Array.isArray(value)?[...new Set(value.filter(item=>typeof item==='string'))].slice(0,5000):[];
  }
  return normalizeSettings(value);
}
function loadScopedLocal() {
  const favorites=storage.read(localKey('favorites'),[]);
  const playlists=storage.read(localKey('playlists'),[]);
  const settings=storage.read(localKey('settings'),{});
  state.favorites=Array.isArray(favorites)?favorites.filter(value=>typeof value==='string').slice(0,5000):[];
  state.playlists=Array.isArray(playlists)?playlists.filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&Array.isArray(item.trackIds)).slice(0,300):[];
  state.settings=normalizeSettings(settings);
  state.cloudVersions={playlists:null,favorites:null,settings:null};
  state.cloudConflicts={};
  state.cloudReady=false;
}
function saveLocal() {
  writeLocal('favorites', state.favorites);
  writeLocal('playlists', state.playlists);
  writeLocal('settings', state.settings);
}
function applyTheme() {
  const selected = themes[state.settings.theme] ? state.settings.theme : 'dark-red';
  document.documentElement.classList.toggle('reduce-motion', state.settings.reducedMotion);
  const [bg, red, orange] = themes[selected];
  document.documentElement.style.setProperty('--bg', bg);
  document.documentElement.style.setProperty('--red', red);
  document.documentElement.style.setProperty('--orange', orange);
  document.documentElement.style.setProperty('--accent', `linear-gradient(115deg,${red},${orange})`);
  document.documentElement.style.colorScheme = selected === 'light' ? 'light' : 'dark';
  if (selected === 'light') {
    document.documentElement.style.setProperty('--panel', '#ffffff');
    document.documentElement.style.setProperty('--panel2', '#f6edf0');
    document.documentElement.style.setProperty('--line', '#dfd1d7');
    document.documentElement.style.setProperty('--text', '#21191e');
    document.documentElement.style.setProperty('--muted', '#766a71');
  } else {
    for (const [key, value] of [['--panel','#151316'],['--panel2','#1b181b'],['--line','#2a2429'],['--text','#f6f0f1'],['--muted','#a79da3']]) document.documentElement.style.setProperty(key, value);
  }
}
function visibleTracks() {
  let list = state.tracks;
  if (state.page === 'favorites') list = list.filter(track => state.favorites.includes(track.id));
  if (state.page === 'playlists' && state.activePlaylist) {
    const playlist = state.playlists.find(item => item.id === state.activePlaylist);
    list = list.filter(track => playlist?.trackIds.includes(track.id));
  }
  const query = state.search.trim().toLocaleLowerCase();
  if (query) list = list.filter(track => `${track.title} ${track.artist} ${track.album}`.toLocaleLowerCase().includes(query));
  return list;
}
function renderTracks(list) {
  if (!list.length) return `<div class="empty-state"><b>Здесь пока пусто</b>Добавь аудиофайлы в медиатеку. Файлы сохраняются локально в IndexedDB и не отправляются на сервер.<br><br><label class="primary-button file-label">Выбрать аудио<input id="file-input-empty" type="file" accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac" multiple></label></div>`;
  return `<div class="track-list">${list.map(track => `<article class="track-row ${state.currentId===track.id?'is-playing':''}"><div class="track-thumb" aria-hidden="true">♫</div><div class="track-meta"><b>${escapeHtml(track.title)}</b><span>${escapeHtml(track.artist)} · ${escapeHtml(track.album)}${track.duration ? ` · ${formatTime(track.duration)}` : ''}</span></div><div class="row-actions"><button class="small-button" data-action="play-track" data-id="${escapeHtml(track.id)}" aria-label="Воспроизвести ${escapeHtml(track.title)}">▶</button><button class="small-button ${state.favorites.includes(track.id)?'active':''}" data-action="favorite" data-id="${escapeHtml(track.id)}" aria-label="Избранное">♥</button><button class="small-button ${state.queueIds.includes(track.id)?'active':''}" data-action="queue-track" data-id="${escapeHtml(track.id)}" aria-label="Добавить в очередь">＋</button>${state.page==='playlists'&&state.activePlaylist?`<button class="small-button" data-action="remove-playlist-track" data-id="${escapeHtml(track.id)}" aria-label="Убрать из плейлиста">−</button>`:`<button class="small-button" data-action="add-playlist-track" data-id="${escapeHtml(track.id)}" aria-label="Добавить в плейлист">≡</button>`}<button class="small-button danger-button" data-action="remove-track" data-id="${escapeHtml(track.id)}" aria-label="Удалить из медиатеки">×</button></div></article>`).join('')}</div>`;
}function librarySummary() {
  const count = state.tracks.length;
  const duration = state.tracks.reduce((sum, track) => sum + (Number(track.duration) || 0), 0);
  return `<div class="stats-grid"><div class="stat-card"><strong>${count}</strong><span>Треков в этой сессии</span></div><div class="stat-card"><strong>${state.favorites.length}</strong><span>Избранное</span></div><div class="stat-card"><strong>${formatTime(duration)}</strong><span>Известная длительность</span></div></div>`;
}
function pageContent() {
  if (state.page === 'search') return `<div class="page-head"><div><div class="eyebrow">YOUR MUSIC</div><h1 class="page-title">Поиск</h1><p class="muted">Поиск по названию, исполнителю и альбому в локальной медиатеке.</p></div></div>${state.search.trim() ? renderTracks(visibleTracks()) : '<div class="empty-state"><b>Найди свою музыку</b>Начни вводить запрос в строке поиска сверху.</div>'}`;
  if (state.page === 'home') return `<section class="hero"><div class="eyebrow">QWEMU MUSIC · INFINITY EVOLUTION</div><h1>Твоя музыка.<br><span style="color:#ff9868">Твои правила.</span></h1><p>Веб-плеер для собственной музыкальной коллекции. Аудиофайлы сохраняются локально в IndexedDB браузера; в облако отправляются только метаданные аккаунта, если включена синхронизация.</p><div class="hero-actions"><label class="primary-button file-label">＋ Добавить музыку<input id="file-input-hero" type="file" accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac" multiple></label><button class="secondary-button" data-page="library">Открыть медиатеку</button></div></section>${librarySummary()}<div class="section-head"><div><h2>Недавно добавленные</h2><p>Треки, недавно добавленные в локальную медиатеку</p></div><button class="text-button" data-page="library">Вся медиатека →</button></div>${renderTracks([...state.tracks].slice(-6).reverse())}`;
  if (state.page === 'library') return `<div class="page-head"><div><div class="eyebrow">YOUR COLLECTION</div><h1 class="page-title">Медиатека</h1><p class="muted">Аудиофайлы хранятся локально в IndexedDB и не загружаются на сервер. Очистка данных сайта удалит локальные копии.</p></div><label class="primary-button file-label">＋ Добавить файлы<input id="file-input-library" type="file" accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac" multiple></label></div>${renderTracks(visibleTracks())}`;
  if (state.page === 'favorites') return `<div class="page-head"><div><div class="eyebrow">YOUR FAVORITES</div><h1 class="page-title">Избранное</h1><p class="muted">Список избранного хранится локально.</p></div></div>${renderTracks(visibleTracks())}`;
  if (state.page === 'playlists') return `<div class="page-head"><div><div class="eyebrow">PERSONAL COLLECTIONS</div><h1 class="page-title">Плейлисты</h1><p class="muted">Создавай подборки из треков, добавленных в текущей сессии.</p></div><button class="primary-button" data-action="create-playlist">＋ Новый плейлист</button></div>${state.activePlaylist ? `<button class="text-button" data-action="back-playlists">← Все плейлисты</button><div class="section-head"><h2>${escapeHtml(state.playlists.find(p=>p.id===state.activePlaylist)?.name||'Плейлист')}</h2></div>${renderTracks(visibleTracks())}` : `<div class="playlist-grid">${state.playlists.map(p=>`<article class="playlist-card"><div class="eyebrow">QWEMU PLAYLIST</div><h3>${escapeHtml(p.name)}</h3><p>${p.trackIds.length} треков · ${escapeHtml(p.description||'Без описания')}</p><button class="secondary-button" data-action="open-playlist" data-id="${escapeHtml(p.id)}">Открыть</button> <button class="small-button" data-action="rename-playlist" data-id="${escapeHtml(p.id)}" aria-label="Переименовать">✎</button> <button class="small-button" data-action="delete-playlist" data-id="${escapeHtml(p.id)}" aria-label="Удалить">×</button></article>`).join('')}</div>${state.playlists.length?'':'<div class="empty-state"><b>Плейлистов ещё нет</b>Создай первую подборку — кнопка находится справа вверху.</div>'}`}`;
  if (state.page === 'settings') {
    const conflictNames={playlists:'Плейлисты',favorites:'Избранное',settings:'Настройки'};
    const conflicts=Object.entries(state.cloudConflicts).map(([key])=>`<article class="surface" style="margin-top:10px"><h3>${conflictNames[key]||key}</h3><p class="muted">Эти данные были изменены на другом устройстве. Выбери, какую версию оставить.</p><button class="secondary-button" data-action="resolve-cloud-remote" data-key="${key}">Использовать облачную</button> <button class="primary-button" data-action="resolve-cloud-local" data-key="${key}">Оставить эту версию</button></article>`).join('');
    return `<div class="page-head"><div><div class="eyebrow">PREFERENCES</div><h1 class="page-title">Настройки</h1><p class="muted">Настройки веб-версии отдельно от Desktop Edition.</p></div></div><section class="surface"><h2>Внешний вид</h2><div class="form-grid"><label>Тема<select id="theme-select">${Object.keys(themes).map(theme=>`<option value="${theme}" ${state.settings.theme===theme?'selected':''}>${theme}</option>`).join('')}</select></label><label>Громкость по умолчанию<input id="volume-setting" type="range" min="0" max="1" step="0.01" value="${state.settings.volume}"></label><label class="motion-setting"><input id="reduced-motion-setting" type="checkbox" ${state.settings.reducedMotion?'checked':''}> Уменьшить анимации</label></div></section><section class="surface" style="margin-top:14px"><h2>Данные и приватность</h2><p class="muted">Аудиофайлы обрабатываются браузером и не передаются в Cloudflare. При входе синхронизируются только структурированные метаданные аккаунта.</p><button class="secondary-button" data-action="sync">Синхронизировать метаданные</button></section>${conflicts?'<section class="surface" style="margin-top:14px"><h2>Конфликты синхронизации</h2><p class="muted">Локальные изменения сохранены и не перезаписаны автоматически.</p>'+conflicts+'</section>':''}`;
  }
  if (state.page === 'profile') return `<div class="page-head"><div><div class="eyebrow">ACCOUNT</div><h1 class="page-title">Профиль</h1></div></div>${state.user ? `<section class="surface"><h2>${escapeHtml(state.user.displayName)}</h2><p class="muted">@${escapeHtml(state.user.username)} · ${escapeHtml(state.user.email||'Почта не указана')}</p><form id="profile-edit-form" class="form-grid"><label>Отображаемое имя<input name="displayName" required minlength="2" maxlength="32" value="${escapeHtml(state.user.displayName)}"></label><label>Email<input name="email" type="email" maxlength="160" value="${escapeHtml(state.user.email||'')}"></label><button class="primary-button" type="submit">Сохранить профиль</button></form><button class="secondary-button" data-action="logout">Выйти</button></section>` : `<div class="empty-state"><b>Ты используешь локальный режим</b>Войди в аккаунт, чтобы сохранять плейлисты и настройки в веб-версии.<br><br><button class="primary-button" data-action="open-auth">Войти или зарегистрироваться</button></div>`}`;
  return '';
}
let mediaSessionMetadataId = null;
function updateMediaSession() {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  const current = state.tracks.find(track => track.id === state.currentId);
  const status = audio.getStatus();
  try {
    session.playbackState = status.playing ? 'playing' : (state.currentId ? 'paused' : 'none');
    const currentId = current?.id ?? null;
    if (currentId !== mediaSessionMetadataId) {
      session.metadata = current && typeof MediaMetadata !== 'undefined'
        ? new MediaMetadata({ title: current.title, artist: current.artist, album: current.album })
        : null;
      mediaSessionMetadataId = currentId;
    }
    if (current && status.duration > 0 && typeof session.setPositionState === 'function') {
      session.setPositionState({ duration: status.duration, playbackRate: $('#audio').playbackRate || 1, position: Math.min(status.position, status.duration) });
    }
  } catch (_) { /* Unsupported metadata or position state is non-fatal. */ }
}
function configureMediaSession() {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  const handlers = {
    play: () => {
      if (state.currentId) void audio.resume().catch(error => toast(error.message));
      else { const available = visibleTracks(); const first = available[0] || state.tracks[0]; if (first) void playFromCurrentList(first.id); }
    },
    pause: () => audio.pause(),
    stop: stopPlayback,
    previoustrack: () => advance(-1),
    nexttrack: () => advance(1),
    seekbackward: details => { const status = audio.getStatus(); const offset = Number.isFinite(details?.seekOffset) ? details.seekOffset : 10; audio.seek(Math.max(0, status.position - offset)); },
    seekforward: details => { const status = audio.getStatus(); const offset = Number.isFinite(details?.seekOffset) ? details.seekOffset : 10; audio.seek(Math.min(status.duration, status.position + offset)); },
    seekto: details => { if (Number.isFinite(details?.seekTime)) audio.seek(details.seekTime); }
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { session.setActionHandler(action, handler); } catch (_) { /* This browser may not support an action. */ }
  }
}
function render() {
  $('#view').innerHTML = pageContent();
  $('#queue-list').innerHTML = renderQueue();
  document.querySelectorAll('[data-page]').forEach(button => button.classList.toggle('active', button.dataset.page === state.page));
  $('#account-button').textContent = state.user ? state.user.displayName : 'Войти';
  $('#account-button').setAttribute('aria-label', state.user ? 'Открыть профиль' : 'Войти в аккаунт');
  const current = state.tracks.find(track => track.id === state.currentId);
  $('#player-title').textContent = current?.title || 'Ничего не воспроизводится';
  $('#player-artist').textContent = current?.artist || 'Добавь аудиофайлы из своей коллекции';
  $('#cover').textContent = current ? '♫' : 'Q';
  $('#play').textContent = audio.getStatus().playing ? 'Ⅱ' : '▶';
  $('#repeat').classList.toggle('active', state.repeat); $('#repeat').setAttribute('aria-label',state.repeat?'Выключить повтор':'Включить повтор');
  $('#shuffle').classList.toggle('active', state.shuffle); $('#shuffle').setAttribute('aria-pressed', String(state.shuffle));
  $('#queue-toggle').setAttribute('aria-label', 'Очередь воспроизведения: ' + currentQueueTracks().length + ' треков');
  $('#play').setAttribute('aria-label', audio.getStatus().playing ? 'Пауза' : 'Воспроизвести');
  updateMediaSession();
}
function setPage(page) {
  if (!['home','search','library','playlists','favorites','settings','profile'].includes(page)) return;
  state.page = page; render();
}
function persistCloud(key, value) {
  const userId=state.user?.id;
  if(!userId||state.authTransition)return Promise.resolve(false);
  let snapshot;
  try { snapshot=JSON.parse(JSON.stringify(value)); }
  catch(error) { toast(`Не удалось подготовить облачные данные: ${error.message}`); return Promise.resolve(false); }

  const pending=readCloudPending();
  const queuedAt=Date.now()*1000+(++state.pendingSequence%1000);
  pending[key]={value:snapshot,baseUpdatedAt:state.cloudVersions[key]??null,queuedAt};
  try { storage.write(localKey('pendingCloud'),pending); }
  catch(error) { toast(`Не удалось сохранить очередь синхронизации: ${error.message}`); return Promise.resolve(false); }

  let attempted=null;
  return cloudWrites.enqueue(`${userId}:${key}`,async()=>{
    if(state.user?.id!==userId||state.authTransition)return false;
    const latest=readCloudPending()[key];
    if(!latest)return true;
    attempted=latest;
    const expectedUpdatedAt=state.cloudVersions[key]??latest.baseUpdatedAt??null;
    const result=await api.request(`/api/${key}`,{
      method:'PUT',
      headers:auth.csrfHeaders(),
      body:{value:latest.value,expectedUpdatedAt}
    });
    state.cloudVersions[key]=result.updatedAt;
    if(readCloudPending()[key]?.queuedAt===latest.queuedAt)clearCloudPending(key);
    delete state.cloudConflicts[key];
    state.cloudReady=true;
    return true;
  }).catch(error=>{
    if(error.status===409) {
      const current=error.payload?.current||{};
      state.cloudConflicts[key]={
        localValue:attempted?.value??snapshot,
        remoteValue:current.value??(key==='settings'?{}:[]),
        remoteUpdatedAt:current.updatedAt??null
      };
      if(state.page==='settings')render();
      toast('Облачные данные изменились на другом устройстве. Выбери версию в настройках.');
    } else {
      toast(`Изменения сохранены локально и ожидают синхронизации: ${error.message}`);
    }
    return false;
  });
}
function resolveCloudConflict(key,choice) {
  const conflict=state.cloudConflicts[key];
  if(!conflict)return;
  state.cloudVersions[key]=conflict.remoteUpdatedAt;
  if(choice==='remote') {
    state[key]=normalizeCloudValue(key,conflict.remoteValue);
    clearCloudPending(key);
    writeLocal(key,state[key]);
    delete state.cloudConflicts[key];
    applyTheme();
    render();
    toast('Использована облачная версия.');
    return;
  }
  const localValue=normalizeCloudValue(key,conflict.localValue);
  state[key]=localValue;
  delete state.cloudConflicts[key];
  writeLocal(key,state[key]);
  render();
  persistCloud(key,localValue).then(ok=>toast(ok?'Локальная версия отправлена в облако.':'Локальная версия сохранена; синхронизация ожидает повторной попытки.'));
}
async function loadCloud() {
  const userId=state.user?.id;
  if(!userId||state.authTransition)return;
  await cloudWrites.drain();
  if(state.user?.id!==userId||state.authTransition)return;
  const requestId=++state.cloudLoadId;
  try {
    const [playlists,favorites,settings]=await Promise.all(['playlists','favorites','settings'].map(key=>api.request(`/api/${key}`)));
    if(requestId!==state.cloudLoadId||state.user?.id!==userId||state.authTransition)return;
    const remote={playlists,favorites,settings};
    const pending=readCloudPending();
    const retry=[];
    const initialUpload=[];
    for(const key of ['playlists','favorites','settings']) {
      const row=remote[key];
      const remoteVersion=row.updatedAt??null;
      const remoteValue=normalizeCloudValue(key,row.value);
      state.cloudVersions[key]=remoteVersion;
      const localPending=pending[key];
      if(localPending) {
        state[key]=normalizeCloudValue(key,localPending.value);
        if((localPending.baseUpdatedAt??null)===remoteVersion) {
          delete state.cloudConflicts[key];
          retry.push(key);
        } else {
          state.cloudConflicts[key]={localValue:state[key],remoteValue,remoteUpdatedAt:remoteVersion};
        }
      } else if(remoteVersion!==null) {
        // The server is authoritative: removed items must not reappear from stale local snapshots.
        state[key]=remoteValue;
        delete state.cloudConflicts[key];
      } else {
        // First sync for a new account: preserve the user's local-only metadata.
        const initial=state.bootstrapData?.[key]??state[key];
        state[key]=normalizeCloudValue(key,initial);
        initialUpload.push(key);
      }
    }
    state.bootstrapData=null;
    saveLocal();
    state.cloudReady=true;
    applyTheme();
    render();
    for(const key of [...retry,...initialUpload])persistCloud(key,state[key]);
    if(Object.keys(state.cloudConflicts).length)toast('Обнаружен конфликт синхронизации. Проверь раздел «Настройки».');
  } catch(error) {
    if(requestId===state.cloudLoadId&&state.user?.id===userId&&!state.authTransition) {
      toast(`Аккаунт доступен, но метаданные не загружены: ${error.message}`);
    }
  }
}
async function addFiles(fileList) {
  await libraryRestorePromise;
  const selected = [...(fileList || [])].filter(file => file instanceof File && (file.type.startsWith('audio/') || /\.(mp3|wav|flac|ogg|oga|m4a|aac|aiff)$/i.test(file.name)));
  if (selected.length > 500) { toast('За один импорт можно добавить не более 500 файлов.'); return; }
  if (!selected.length) { toast('Не найдено поддерживаемых аудиофайлов.'); return; }
  const files = selected.filter(file => file.size > 0 && file.size <= 512 * 1024 * 1024);
  const currentBytes = state.tracks.reduce((sum, track) => sum + (Number(track.size) || 0), 0); let planned = 0;
  const bounded = files.filter(file => { if (planned + file.size > Math.max(0, 2 * 1024 * 1024 * 1024 - currentBytes)) return false; planned += file.size; return true; });
  if (bounded.length !== selected.length) toast('Некоторые файлы пропущены из-за лимита: 512 МиБ на файл, 2 ГиБ суммарно.');
  if (state.tracks.length + bounded.length > 5000) { toast('Лимит Web Edition — 5000 треков.'); return; }
  const existing = new Set(state.tracks.map(track => track.id)); const addedTracks = [];
  for (const file of bounded) {
    let id; try { id = await fingerprintFile(file); } catch (error) { toast(error?.message || 'Не удалось проверить аудиофайл.'); return; }
    if (existing.has(id)) continue;
    const title = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || file.name;
    const track = { id, name: file.name, title, artist: 'Неизвестный исполнитель', album: 'Локальный файл', file, size: file.size, lastModified: file.lastModified, duration: 0, addedAt: Date.now() + addedTracks.length };
    addedTracks.push(track); existing.add(id);
  }
  state.tracks.push(...addedTracks); let stored = false;
  if (addedTracks.length) {
    try {
      await library.putMany(addedTracks);
      state.libraryReady = true;
      for (const track of addedTracks) state.persistedTrackIds.add(track.id);
      stored = true;
    } catch (error) { toast('Не удалось сохранить файлы между запусками: ' + error.message); }
  }
  render(); if (stored) toast('Добавлено и сохранено файлов: ' + addedTracks.length + '.'); else if (!addedTracks.length) toast('Выбранные файлы уже находятся в медиатеке.');
}
async function restoreLocalLibrary() {
  try {
    const restored = await library.list();
    state.libraryReady = true;
    for (const track of restored) state.persistedTrackIds.add(track.id);
    const existing = new Set(state.tracks.map(track => track.id));
    const missing = restored.filter(track => !existing.has(track.id));
    if (missing.length) { state.tracks.push(...missing); render(); }
  } catch (error) { state.libraryReady = false; toast('Локальная медиатека недоступна: ' + error.message + '. Музыка останется доступна до закрытия страницы.'); }
}
async function playTrack(id) {
  const index = state.tracks.findIndex(track => track.id === id); if (index < 0) return;
  const track = state.tracks[index];
  const requestId = ++state.playRequestId;
  try {
    await audio.play(track);
    if (requestId !== state.playRequestId) return;
    state.currentId = id;
    const duration = audio.getStatus().duration;
    if (Number.isFinite(duration) && duration > 0) {
      track.duration = duration;
      void library.putMany([track]).then(() => { state.libraryReady = true; state.persistedTrackIds.add(id); }).catch(error => toast('Не удалось сохранить длительность трека: ' + error.message));
    }
    $('#duration').textContent = formatTime(duration);
    render();
  } catch (error) {
    if (requestId !== state.playRequestId) return;
    audio.stop(); state.currentId = null; render();
    toast(`Не удалось воспроизвести «${track.title}»: ${error.message || 'проверь формат файла и поддержку браузера'}`);
  }
}
function stopPlayback() {
  state.playRequestId += 1;
  audio.stop();
  state.currentId = null;
  render();
}
function currentQueueTracks() {
  const byId = new Map(state.tracks.map(track => [track.id, track]));
  return state.queueIds.map(id => byId.get(id)).filter(Boolean);
}
async function playFromCurrentList(id) {
  const ids = visibleTracks().map(track => track.id);
  state.queueIds = ids.length ? ids : state.tracks.map(track => track.id);
  await playTrack(id);
}
function addToQueue(id) {
  if (!state.tracks.some(track => track.id === id)) return;
  if (state.queueIds.includes(id)) { toast('Трек уже находится в очереди.'); return; }
  if (!state.queueIds.length) {
    state.queueIds = [id];
  } else {
    const current = state.queueIds.indexOf(state.currentId);
    state.queueIds.splice(current >= 0 ? current + 1 : state.queueIds.length, 0, id);
  }
  render(); toast('Добавлено в очередь.');
}
function removeFromQueue(id) {
  if (id === state.currentId) { toast('Нельзя убрать текущий трек из очереди.'); return; }
  state.queueIds = state.queueIds.filter(value => value !== id); render();
}
function renderQueue() {
  const queue = currentQueueTracks();
  if (!queue.length) return '<div class="queue-empty">Очередь пока пуста. Добавь композиции кнопкой ＋.</div>';
  return '<ol class="queue-list">' + queue.map(track => '<li class="queue-item ' + (track.id === state.currentId ? 'is-playing' : '') + '"><button class="queue-play" data-action="play-queued" data-id="' + escapeHtml(track.id) + '"><span class="queue-mark">♫</span><span><b>' + escapeHtml(track.title) + '</b><small>' + escapeHtml(track.artist) + '</small></span></button><button class="queue-remove" data-action="remove-queued" data-id="' + escapeHtml(track.id) + '" aria-label="Убрать из очереди"' + (track.id === state.currentId ? ' disabled' : '') + '>×</button></li>').join('') + '</ol>';
}
async function removeTrack(id) {
  const track = state.tracks.find(item => item.id === id);
  if (!track || !confirm('Удалить «' + track.title + '» из медиатеки? Исходный файл устройства не будет удалён.')) return;
  if (state.persistedTrackIds.has(id) || !state.libraryReady) {
    try {
      await library.remove(id);
      state.libraryReady = true;
      state.persistedTrackIds.delete(id);
    } catch (error) {
      toast('Не удалось удалить запись из IndexedDB. Трек и его метаданные оставлены без изменений: ' + error.message);
      return;
    }
  }
  if (state.currentId === id) stopPlayback();
  state.tracks = state.tracks.filter(item => item.id !== id);
  state.queueIds = state.queueIds.filter(value => value !== id);
  if (state.favorites.includes(id)) {
    state.favorites = state.favorites.filter(value => value !== id);
    writeLocal('favorites', state.favorites);
    persistCloud('favorites', state.favorites);
  }
  let changed = false;
  for (const playlist of state.playlists) {
    const next = playlist.trackIds.filter(value => value !== id);
    if (next.length !== playlist.trackIds.length) { playlist.trackIds = next; changed = true; }
  }
  if (changed) { writeLocal('playlists', state.playlists); persistCloud('playlists', state.playlists); }
  render();
  toast('Трек удалён из медиатеки. Файл на устройстве не затронут.');
}
function advance(direction) {
  if (!state.queueIds.length) {
    const visible = visibleTracks();
    const source = visible.length ? visible : state.tracks;
    state.queueIds = source.map(track => track.id);
  }
  const queue = currentQueueTracks(); if (!queue.length) return;
  if (direction < 0 && audio.getStatus().position > 3) { audio.seek(0); return; }
  const current = queue.findIndex(track => track.id === state.currentId); let next;
  if (direction > 0 && state.shuffle && queue.length > 1) { const choices = queue.filter(track => track.id !== state.currentId); next = choices[Math.floor(Math.random() * choices.length)]; }
  else { const index = current < 0 ? (direction > 0 ? 0 : queue.length - 1) : (current + direction + queue.length) % queue.length; next = queue[index]; }
  if (next) void playTrack(next.id);
}
function toggleFavorite(id) {
  state.favorites = state.favorites.includes(id) ? state.favorites.filter(value => value !== id) : [...state.favorites, id].slice(0,5000);
  writeLocal('favorites', state.favorites); persistCloud('favorites', state.favorites); render();
}
function createPlaylist() {
  const name = prompt('Название плейлиста:'); if (!name) return;
  const clean = name.trim().slice(0,60); if (!clean) return;
  if (state.playlists.length >= 300) { toast('Достигнут лимит в 300 плейлистов.'); return; }
  const playlist = { id: uid(), name: clean, description: '', trackIds: [] };
  state.playlists.push(playlist); writeLocal('playlists', state.playlists); persistCloud('playlists', state.playlists); render(); toast('Плейлист создан.');
}
function renamePlaylist(id) {
  const playlist=state.playlists.find(item=>item.id===id);if(!playlist)return;
  const name=prompt('Новое название плейлиста:',playlist.name);if(name===null)return;
  const clean=name.trim().slice(0,60);if(!clean){toast('Название не может быть пустым.');return;}
  playlist.name=clean;writeLocal('playlists',state.playlists);persistCloud('playlists',state.playlists);render();toast('Плейлист переименован.');
}
function deletePlaylist(id) {
  const playlist=state.playlists.find(item=>item.id===id);if(!playlist)return;
  if(!confirm(`Удалить плейлист «${playlist.name}»? Аудиофайлы останутся в медиатеке.`))return;
  state.playlists=state.playlists.filter(item=>item.id!==id);if(state.activePlaylist===id)state.activePlaylist=null;
  writeLocal('playlists',state.playlists);persistCloud('playlists',state.playlists);render();toast('Плейлист удалён.');
}
function addTrackToPlaylist(trackId) {
  if(!state.playlists.length){toast('Сначала создай плейлист.');return;}
  const options=state.playlists.map((item,index)=>`${index+1}. ${item.name}`).join('\n');
  const answer=prompt(`В какой плейлист добавить трек? Введи номер:\n${options}`);if(answer===null)return;
  const index=Number(answer)-1;const playlist=Number.isInteger(index)?state.playlists[index]:null;
  if(!playlist){toast('Номер плейлиста не распознан.');return;}
  if(!playlist.trackIds.includes(trackId))playlist.trackIds.push(trackId);
  writeLocal('playlists',state.playlists);persistCloud('playlists',state.playlists);render();toast('Трек добавлен в плейлист.');
}
function removeTrackFromPlaylist(trackId) {
  const playlist=state.playlists.find(item=>item.id===state.activePlaylist);if(!playlist)return;
  playlist.trackIds=playlist.trackIds.filter(id=>id!==trackId);writeLocal('playlists',state.playlists);persistCloud('playlists',state.playlists);render();toast('Трек убран из плейлиста.');
}
async function submitAuth(event) {
  event.preventDefault(); const errorNode = $('#auth-error'); errorNode.textContent = '';
  const username = $('#auth-username').value.trim(); const password = $('#auth-password').value;
  try {
    const localBootstrap={favorites:[...state.favorites],playlists:JSON.parse(JSON.stringify(state.playlists)),settings:{...state.settings}};
    if (state.authMode === 'register') {
      const displayName = $('#auth-display').value.trim(); const email = $('#auth-email').value.trim();
      state.user = await auth.register({ username, displayName, email, password });
      state.bootstrapData=localBootstrap;
    } else {
      state.user = await auth.login(username, password);
      state.bootstrapData=null;
    }
    state.cloudLoadId += 1;
    loadScopedLocal(); applyTheme();
    $('#auth-dialog').close(); $('#auth-form').reset(); render(); await loadCloud(); toast(`Добро пожаловать, ${state.user.displayName}.`);
  } catch (error) { errorNode.textContent = error.message; }
}
function setAuthMode(mode) {
  state.authMode = mode; const register = mode === 'register';
  $('#auth-heading').textContent = register ? 'Создание аккаунта' : 'Вход в QWEMU';
  $('#display-label').classList.toggle('hidden', !register); $('#email-label').classList.toggle('hidden', !register);
  $('#auth-display').required = register; $('#auth-password').autocomplete = register ? 'new-password' : 'current-password';
  $('#auth-submit').textContent = register ? 'Создать аккаунт' : 'Войти';
  $('#auth-switch').textContent = register ? 'Уже есть аккаунт? Войти' : 'Создать аккаунт';
  $('#auth-switch').dataset.action = register ? 'switch-login' : 'switch-register';
  $('#auth-error').textContent = '';
}
function openAuth() { setAuthMode('login'); $('#auth-dialog').showModal(); }

document.addEventListener('click', async event => {
  const page = event.target.closest('[data-page]'); if (page) { setPage(page.dataset.page); return; }
  const action = event.target.closest('[data-action]'); if (!action) return;
  const { action: name, id, key } = action.dataset;
  if (name === 'play-track') await playFromCurrentList(id);
  else if (name === 'play-queued') await playTrack(id);
  else if (name === 'queue-track') addToQueue(id);
  else if (name === 'remove-queued') removeFromQueue(id);
  else if (name === 'remove-track') await removeTrack(id);
  else if (name === 'close-queue') $('#queue-dialog').close();
  else if (name === 'favorite') toggleFavorite(id);
  else if (name === 'create-playlist') createPlaylist();
  else if (name === 'rename-playlist') renamePlaylist(id);
  else if (name === 'delete-playlist') deletePlaylist(id);
  else if (name === 'add-playlist-track') addTrackToPlaylist(id);
  else if (name === 'remove-playlist-track') removeTrackFromPlaylist(id);
  else if (name === 'open-playlist') { state.activePlaylist = id; render(); }
  else if (name === 'back-playlists') { state.activePlaylist = null; render(); }
  else if (name === 'open-auth') openAuth();
  else if (name === 'close-auth') $('#auth-dialog').close();
  else if (name === 'switch-register') setAuthMode('register');
  else if (name === 'switch-login') setAuthMode('login');
  else if (name === 'logout') {
    state.authTransition = true;
    state.cloudLoadId += 1;
    try {
      await cloudWrites.drain();
      await auth.logout();
      state.user = null; state.cloudReady = false; loadScopedLocal(); applyTheme(); render(); toast('Выход выполнен.');
    } catch (error) { toast(error.message); }
    finally { state.authTransition = false; }
  }
  else if (name === 'sync') { await loadCloud(); toast(state.cloudReady ? 'Проверка синхронизации завершена.' : 'Синхронизация пока недоступна.'); }
  else if (name === 'resolve-cloud-local') resolveCloudConflict(key,'local');
  else if (name === 'resolve-cloud-remote') resolveCloudConflict(key,'remote');
  else if (name === 'stop') stopPlayback();
  else if (name === 'repeat') { state.repeat=!state.repeat; audio.setRepeat(state.repeat); render(); }
  else if (name === 'shuffle') { state.shuffle=!state.shuffle; render(); toast(state.shuffle?'Перемешивание включено.':'Перемешивание выключено.'); }
});
document.addEventListener('change', event => {
  if (event.target.matches('input[type="file"]')) { addFiles(event.target.files); event.target.value = ''; }
  if (event.target.id === 'theme-select') { state.settingsRevision += 1; state.settings.theme = validThemes.includes(event.target.value)?event.target.value:'dark-red'; applyTheme(); saveLocal(); persistCloud('settings', state.settings); }
  if (event.target.id === 'volume-setting') { state.settingsRevision += 1; state.settings.volume = Number(event.target.value); $('#volume').value = String(state.settings.volume); audio.setVolume(state.settings.volume); saveLocal(); persistCloud('settings', state.settings); }
  if (event.target.id === 'reduced-motion-setting') { state.settingsRevision += 1; state.settings.reducedMotion = event.target.checked; applyTheme(); saveLocal(); persistCloud('settings', state.settings); }
});
$('#auth-form').addEventListener('submit', submitAuth);
document.addEventListener('submit', async event => {
  if(event.target.id!=='profile-edit-form')return;event.preventDefault();
  const form=new FormData(event.target);try{state.user=await auth.updateProfile({displayName:String(form.get('displayName')||'').trim(),email:String(form.get('email')||'').trim()});render();toast('Профиль сохранён.');}
  catch(error){toast(`Не удалось сохранить профиль: ${error.message}`);}
});
$('#account-button').addEventListener('click', () => setPage(state.user ? 'profile' : (openAuth(), state.page)));
$('#search').addEventListener('input', event => { state.search = event.target.value; if (state.search.trim()) state.page = 'search'; render(); const input=$('#search'); input.focus(); input.setSelectionRange(input.value.length,input.value.length); });
$('#stop').addEventListener('click', stopPlayback);
$('#repeat').addEventListener('click', () => { state.repeat=!state.repeat; audio.setRepeat(state.repeat); render(); });
$('#shuffle').addEventListener('click', () => { state.shuffle=!state.shuffle; render(); toast(state.shuffle?'Перемешивание включено.':'Перемешивание выключено.'); });
$('#queue-toggle').addEventListener('click', () => { if (!$('#queue-dialog').open) $('#queue-dialog').showModal(); });
$('#play').addEventListener('click', async () => { if (!state.currentId) { const available=visibleTracks(); const first=available[0] || state.tracks[0]; if (first) await playFromCurrentList(first.id); return; } if (audio.getStatus().playing) audio.pause(); else await audio.resume().catch(error=>toast(error.message)); render(); });
$('#prev').addEventListener('click', () => advance(-1)); $('#next').addEventListener('click', () => advance(1));
$('#seek').addEventListener('input', event => { const duration=audio.getStatus().duration; if(duration>0)audio.seek(duration*Number(event.target.value)/1000); });
$('#volume').value=String(state.settings.volume); audio.setVolume($('#volume').value);
$('#volume').addEventListener('input', event => { audio.setVolume(event.target.value); state.settings.volume=Number(event.target.value); state.settingsRevision += 1; saveLocal(); });
$('#volume').addEventListener('change', () => persistCloud('settings', state.settings));
$('#mute').addEventListener('click', () => { const muted=!$('#audio').muted; $('#audio').muted=muted; $('#mute').textContent=muted?'×':'◖))'; $('#mute').setAttribute('aria-label',muted?'Включить звук':'Отключить звук'); });
audio.on('timeupdate', () => { const status=audio.getStatus(); $('#seek').value=String(status.duration?status.position/status.duration*1000:0); $('#elapsed').textContent=formatTime(status.position); $('#duration').textContent=formatTime(status.duration); updateMediaSession(); });
audio.on('loadedmetadata', () => { const status=audio.getStatus(); $('#duration').textContent=formatTime(status.duration); });
audio.on('play', render); audio.on('pause', render);
audio.on('ended', () => { if (currentQueueTracks().length > 1) advance(1); else { state.currentId=null; audio.stop(); render(); } });
audio.on('error', () => toast('Браузер не смог декодировать этот файл. Попробуй другой формат.'));
document.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='k') { event.preventDefault(); $('#search').focus(); } if (event.key==='Escape' && $('#auth-dialog').open) $('#auth-dialog').close(); });
window.addEventListener('pagehide', () => {
  state.playRequestId += 1;
  audio.destroy();
  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = 'none'; navigator.mediaSession.metadata = null; mediaSessionMetadataId = null; } catch (_) {}
    for (const action of ['play','pause','stop','previoustrack','nexttrack','seekbackward','seekforward','seekto']) {
      try { navigator.mediaSession.setActionHandler(action, null); } catch (_) {}
    }
  }
}, { once: true });

applyTheme(); render();
configureMediaSession();
libraryRestorePromise = restoreLocalLibrary();
const initialAuthGeneration = state.cloudLoadId;
auth.restore().then(async user => {
  if (initialAuthGeneration !== state.cloudLoadId || state.authTransition) return;
  state.user=user; if(user)loadScopedLocal(); applyTheme(); render(); if(user)await loadCloud();
}).catch(error => {
  if (initialAuthGeneration === state.cloudLoadId && !state.authTransition) toast(`Облачный сервис недоступен. Локальный режим продолжает работать: ${error.message}`);
});
