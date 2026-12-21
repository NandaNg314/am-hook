// 专辑页（/https://music.apple.com/{cc}/album/{slug}/{id}），由 app.mjs 挂载
import { createActions, ICON as ACTION_ICON, openRegionCheck, playable, targetOf, normalizeArtistName, toSimplified, isChineseArtistAlias, isChineseGenre } from './actions.mjs';
import { createDetailHeader } from './detail-header.mjs';
import {
  downloadDecryptedTrack,
  saveBlob,
  saveTextFile,
  fetchSongMeta,
  formatParseError,
  selectBestVariant,
  sleepWithSignals,
  combineAbortSignals,
} from './local-download.mjs';

const { formatTime, qualityIcon } = window.AmHook;
const { AmDecrypt, AmI18n } = window;
const { t } = AmI18n;

export const bodyClass = 'album-page';

export function mount({ root, url, signal, player, navigate, onLangChange, toast, restoring }) {
  document.title = t('album.pageTitle');
  const actions = createActions({ signal, player, navigate, toast });
  const $ = (id) => root.querySelector(`#${id}`);
  const pageUrl = decodeURIComponent(url.pathname.slice(1));
  const linkMatch = pageUrl.match(/music\.apple\.com\/([a-z]{2})\/album\/(?:([^/?#]+)\/)?(\d+)/i) || [];
  const country = (linkMatch[1] || 'us').toLowerCase();
  const albumId = linkMatch[3];
  const albumSlug = linkMatch[2] || '';

  // 带 ?i= 的专辑分享链接指向其中一首歌：与官网一样打开专辑页，选中该曲目并滚动到它
  const trackParam = url.searchParams.get('i');
  /** 选中（高亮）的曲目 ID：来自 ?i=，之后单击曲目行切换，单击曲目行以外的地方取消 */
  let selectedId = /^\d+$/.test(trackParam || '') ? trackParam : null;
  // 前进 / 后退恢复了原滚动位置时不再滚动到选中的曲目
  let revealPending = !!selectedId && !restoring;

  /** 当前专辑（amp-api albums 资源）与其中的曲目 */
  let album = null;
  let tracks = [];
  // 头部的资料库按钮（官网的「+」）：专辑连同全部曲目加入资料库，曲目已取到，不再重新请求
  const libraryTarget = () => (album ? targetOf(album, country, { collection: { resource: album, tracks } }) : null);
  const libraryToggle = actions.libraryButton(libraryTarget);
  root.querySelector('.detail-actions').append(Object.assign(document.createElement('span'), { className: 'detail-extra' }));
  // 喜爱（与 Apple Music 相同，喜爱即加入资料库）
  const favoriteToggle = actions.favoriteButton(libraryTarget);
  /** 区域检测（region-check-dialog.mjs）；专辑加载失败时 album 为 null，标题等取自查到的地区 */
  function checkRegions() {
    if (!albumId) return;
    openRegionCheck({ id: albumId, country, resource: album, tracks, slug: albumSlug, toast, signal }).catch((err) => toast(err.message));
  }
  const regionCheckBtn = Object.assign(document.createElement('button'), {
    id: 'region-check-btn',
    className: 'detail-circle-btn',
    type: 'button',
    innerHTML: ACTION_ICON.globe,
    disabled: !albumId,
  });
  function syncRegionCheckBtn() {
    const label = t('rc.button');
    regionCheckBtn.title = label;
    regionCheckBtn.setAttribute('aria-label', label);
  }
  syncRegionCheckBtn();
  regionCheckBtn.addEventListener('click', checkRegions);
  root.querySelector('.detail-extra').append(libraryToggle.button, favoriteToggle.button, regionCheckBtn);
  let rows = new Map();
  let notesExpanded = false;
  let loadToken = 0;

  const ICON = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z" fill="currentColor"/></svg>',
  };

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }

  let alertState = null;
  /** action：提示末尾的按钮 { label(), onClick }（如「区域检测」） */
  function showAlert(kind, message, action = null) {
    alertState = message ? { kind, message, action } : null;
    renderAlert();
  }
  function renderAlert() {
    const a = $('alert');
    a.hidden = !alertState;
    if (!alertState) return;
    a.className = `alert ${alertState.kind}`;
    const msg = typeof alertState.message === 'function' ? alertState.message() : alertState.message;
    // 支持 \n 分段渲染（如批量下载的逐首失败清单），单行时行为与原来完全一致
    if (typeof msg === 'string' && msg.includes('\n')) {
      a.replaceChildren(...msg.split('\n').map((line) => {
        const row = document.createElement('div');
        row.textContent = line;
        return row;
      }));
    } else {
      a.textContent = msg;
    }
    const action = alertState.action;
    if (action) {
      const button = el('button', { type: 'button', className: 'alert-action', textContent: action.label() });
      button.addEventListener('click', action.onClick);
      a.append(' ', button);
    }
  }
  const regionAction = { label: () => t('rc.button'), onClick: () => checkRegions() };

  /* ---------- amp-api：与 music.apple.com 专辑页相同的 albums 请求，经服务端 /amp 代理 ---------- */
  // l 按地区支持的语言选择，见 AmI18n.catalogLang
  const ALBUM_PARAMS = {
    platform: 'web',
    extend: 'offers,editorialArtwork,editorialVideo,extendedAssetUrls',
    'art[url]': 'f',
    include: 'record-labels,artists',
    'meta[albums:tracks]': 'popularity',
    'include[songs]': 'artists,composers,albums',
    'include[music-videos]': 'artists',
    'include[playlists]': 'curator',
    'fields[artists]': 'name,url',
    'fields[record-labels]': 'name,url',
    'fields[curators]': 'name',
    views: 'appears-on,more-by-artist,related-videos,other-versions,you-might-also-like,audio-extras,video-extras',
  };

  /**
   * 曲目关系分页参数：首次 tracks 请求的字段由 ALBUM_PARAMS 决定，后续用 next 链接翻页时
   * 若不显式带上同样的 include，多语补全（英/日/中）拿到的曲目会缺关系字段。
   * 之前这里引用了未定义的 TRACK_PARAMS，被外层 catch 静默吞掉，导致第 2 页起的元数据补全直接中断。
   * 刻意不覆盖 fields[songs]：next 链接自带的字段列表（含 discNumber/audioLocale 等）必须保留，
   * 用一份手写字段清单覆盖反而会丢字段、让多碟专辑的分碟序号退化。
   */
  const TRACK_PARAMS = {
    'include[songs]': 'artists,composers,albums',
    'include[music-videos]': 'artists',
    'include[playlists]': 'curator',
    'fields[artists]': 'name,url',
  };

  async function amp(path, params) {
    const url = new URL('/amp' + path, location.origin);
    // 值为 undefined 的参数不传（如地区不支持当前语言时的 l）
    for (const [key, value] of Object.entries(params || {})) if (value !== undefined) url.searchParams.set(key, value);
    let res = await fetch(url);
    if (res.status === 400 && url.searchParams.has('l')) {
      url.searchParams.delete('l');
      res = await fetch(url);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error((data && ((data.errors && data.errors[0] && data.errors[0].detail) || data.msg)) || `HTTP ${res.status}`);
    return data;
  }

  /** artwork.url 模板：{w}x{h}{c}.{f} */
  function artUrl(artwork, w, h = w) {
    return artwork && artwork.url ? artwork.url.replace('{w}', w).replace('{h}', h).replace('{c}', 'bb').replace('{f}', 'jpg') : '';
  }

  /** 目录资源的 url → 本站页面路径；识别不了时按类型与 ID 拼出 */
  function pagePath(resource) {
    const url = (resource.attributes && resource.attributes.url) || '';
    const kind = { songs: 'song', 'music-videos': 'music-video', albums: 'album', artists: 'artist' }[resource.type];
    const m = url.match(/^https:\/\/music\.apple\.com\/([a-z]{2})\/(song|music-video|album|artist)\/([^/?#]+)\/(\d+)/i);
    if (m && m[2] === kind) return `/https://music.apple.com/${m[1].toLowerCase()}/${kind}/${m[3]}/${m[4]}`;
    // 专辑内曲目的 url 是 album/...?i=<id>，统一转成歌曲页
    const slug = url.match(/\/album\/([^/?#]+)\//);
    return `/https://music.apple.com/${country}/${kind}/${slug ? slug[1] : '_'}/${resource.id}`;
  }

  /** editorialNotes 是 HTML，只取纯文本 */
  function plainText(html) {
    return new DOMParser().parseFromString(html || '', 'text/html').body.textContent.trim();
  }

  const explicitBadge = () => el('span', { className: 'explicit', textContent: 'E', title: t('search.explicit') });

  /* ---------- 渲染 ---------- */
  function renderHero() {
    const a = album.attributes;
    document.title = `${a.name} · am-hook`;
    $('title').classList.remove('skeleton');
    $('title').replaceChildren(a.name, a.contentRating === 'explicit' ? explicitBadge() : '');

    const artists = ((album.relationships && album.relationships.artists && album.relationships.artists.data) || [])
      .filter((artist) => artist.attributes && artist.attributes.name);
    const artistEl = $('artist');
    artistEl.classList.remove('skeleton');
    // 艺人名链接到本站艺人页
    artistEl.replaceChildren(...(artists.length && artists.map((artist) => artist.attributes.name).join(' & ') === a.artistName
      ? artists.flatMap((artist, i) => [i ? ' & ' : '', el('a', { href: pagePath(artist), textContent: artist.attributes.name })])
      : [a.artistName || '']));

    const year = (a.releaseDate || '').slice(0, 4);
    $('sub').textContent = [(a.genreNames || [])[0], year].filter(Boolean).join(' · ');

    const traits = a.audioTraits || [];
    // 音质标志与播放条同一套图标
    const badges = [];
    if (traits.includes('hi-res-lossless')) badges.push('hires');
    else if (traits.includes('lossless')) badges.push('lossless');
    if (traits.includes('atmos')) badges.push('atmos');
    if (a.isMasteredForItunes) badges.push('adm');
    $('badges').replaceChildren(...badges.map((key) => qualityIcon(key)));

    const notes = plainText((a.editorialNotes && (a.editorialNotes.standard || a.editorialNotes.short)) || '');
    $('notes').hidden = !notes;
    $('hero').classList.toggle('no-notes', !notes);
    $('notes-text').textContent = notes;
    $('notes').classList.toggle('expanded', notesExpanded);
    requestAnimationFrame(() => {
      const text = $('notes-text');
      $('notes-more').hidden = !notesExpanded && text.scrollHeight <= text.clientHeight + 1;
      $('notes-more').textContent = t(notesExpanded ? 'album.less' : 'album.more');
    });

    renderHeader({ cover: a.artwork, attrs: a, alt: t('album.coverAlt', { title: a.name }) });
  }
  const renderHeader = createDetailHeader({ $, signal, artUrl, rerender: () => { if (album) renderHero(); } });

  /** 可播放的歌曲：播放队列只含这些 */
  const songs = () => tracks.filter((track) => track.type === 'songs' && playable(track));

  /** 曲目艺人：在 artistName 中依次找到各关联艺人的名字并链接到艺人页，分隔符（&、逗号、feat. 等）保留为文字 */
  function trackArtists(track) {
    const name = track.attributes.artistName || '';
    const artists = ((track.relationships && track.relationships.artists && track.relationships.artists.data) || [])
      .filter((artist) => artist.attributes && artist.attributes.name);
    const parts = [];
    let pos = 0;
    for (const artist of artists) {
      const i = name.indexOf(artist.attributes.name, pos);
      if (i < 0) continue;
      if (i > pos) parts.push(name.slice(pos, i));
      parts.push(el('a', { href: pagePath(artist), textContent: artist.attributes.name }));
      pos = i + artist.attributes.name.length;
    }
    if (pos < name.length) parts.push(name.slice(pos));
    return parts;
  }

  function renderTracks() {
    const albumArtist = album.attributes.artistName;
    const discs = new Set(tracks.map((track) => track.attributes.discNumber || 1));
    rows = new Map();
    const nodes = [];
    let lastDisc = null;
    for (const track of tracks) {
      const a = track.attributes;
      const disc = a.discNumber || 1;
      if (discs.size > 1 && disc !== lastDisc) {
        lastDisc = disc;
        nodes.push(el('h2', { className: 'disc-title', textContent: t('album.disc', { n: disc }) }));
      }
      const video = track.type === 'music-videos';
      // 尚未发行的曲目：与官网一样置灰，不能播放，歌曲页在目录中查不到，不做链接
      const unavailable = !playable(track);
      const href = pagePath(track);
      const popular = !video && track.meta && track.meta.popularity >= 0.7;

      const index = video ? el('span', { className: 'track-index', innerHTML: ICON.video })
        : el('span', { className: 'track-index', textContent: String(a.trackNumber || '') });
      const num = el('span', { className: 'track-num' }, index,
        el('span', { className: 'eq', ariaHidden: 'true' }, el('i'), el('i'), el('i'), el('i')));
      let playBtn = null;
      if (!video && !unavailable) {
        playBtn = el('button', { className: 'track-play', type: 'button', innerHTML: ICON.play });
        playBtn.setAttribute('aria-label', t('album.playTrack', { name: a.name }));
        playBtn.addEventListener('click', () => playTrack(track));
        num.append(playBtn);
      }
      if (popular) num.append(el('span', { className: 'track-pop', title: t('album.popular') }));

      const title = el(unavailable ? 'span' : 'a', { className: 'track-title', textContent: a.name, ...(unavailable ? {} : { href }) });
      const main = el('div', { className: 'track-main' },
        el('div', { className: 'track-line' }, title, a.contentRating === 'explicit' ? explicitBadge() : ''),
        a.artistName && a.artistName !== albumArtist ? el('div', { className: 'track-artist' }, ...trackArtists(track)) : null);
      // 「更多」菜单：播放按专辑顺序排队
      const more = actions.moreButton(targetOf(track, country, video || unavailable ? {} : { onPlay: () => playTrack(track) }));

      const row = el('div', { className: `track${video ? ' video' : ''}${unavailable ? ' unavailable' : ''}` }, num, main,
        el('span', { className: 'track-time', textContent: a.durationInMillis ? formatTime(a.durationInMillis / 1000) : '' }), more);
      if (!video && !unavailable) row.addEventListener('dblclick', (e) => { if (!e.target.closest('a, button')) playTrack(track); });
      row.addEventListener('click', (e) => { if (!e.target.closest('a, button')) select(track.id); });
      rows.set(track.id, { row, playBtn });
      nodes.push(row);
    }
    $('tracks').replaceChildren(...nodes);
    $('tracks').hidden = false;
    $('play-all').disabled = $('shuffle').disabled = songs().length === 0;
    syncRows(player.current, !player.transport().paused);
    select(selectedId);
    const target = revealPending && rows.get(selectedId);
    if (target) {
      revealPending = false;
      target.row.scrollIntoView({ block: 'center' });
    }
  }

  function select(id) {
    selectedId = id;
    for (const [trackId, { row }] of rows) row.classList.toggle('selected', trackId === id);
  }
  document.addEventListener('pointerdown', (e) => {
    if (selectedId && !(e.target instanceof Element && e.target.closest('.track'))) select(null);
  }, { signal });

  function renderFooter() {
    const a = album.attributes;
    const lines = [];
    if (a.releaseDate) {
      const date = new Date(`${a.releaseDate}T00:00:00`);
      lines.push(Number.isNaN(date.getTime()) ? a.releaseDate
        : new Intl.DateTimeFormat(AmI18n.lang === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'long' }).format(date));
    }
    const songCount = tracks.filter((track) => track.type === 'songs').length;
    const videoCount = tracks.length - songCount;
    const minutes = Math.round(tracks.reduce((sum, track) => sum + (track.attributes.durationInMillis || 0), 0) / 60000);
    const length = minutes >= 60 ? t('album.hours', { h: Math.floor(minutes / 60), m: minutes % 60 }) : t('album.minutes', { n: minutes });
    lines.push([songCount && t('album.songs', { n: songCount }), videoCount && t('album.videos', { n: videoCount }), minutes && length].filter(Boolean).join(AmI18n.lang === 'zh' ? '，' : ', '));
    if (a.copyright) lines.push(a.copyright);
    if (a.recordLabel && !(a.copyright || '').includes(a.recordLabel)) lines.push(a.recordLabel);
    $('footer').replaceChildren(...lines.map((line) => el('p', { textContent: line })));
    $('footer').hidden = !lines.length;
  }

  /** 下方货架：与官网相同的 views，只保留本站能打开的专辑与 MV */
  const VIEWS = ['other-versions', 'related-videos', 'video-extras', 'more-by-artist', 'appears-on', 'you-might-also-like', 'audio-extras'];
  function renderShelves() {
    const sections = [];
    for (const key of VIEWS) {
      const view = album.views && album.views[key];
      const items = ((view && view.data) || []).filter((res) => res.attributes && (res.type === 'albums' || res.type === 'music-videos'));
      if (!items.length) continue;
      const shelf = el('div', { className: 'shelf' }, ...items.map((res) => {
        const mv = res.type === 'music-videos';
        const a = res.attributes;
        const src = mv ? artUrl(a.artwork, 480, 270) : artUrl(a.artwork, 360);
        const cover = el('span', { className: mv ? 'shelf-art mv' : 'shelf-art' },
          src ? el('img', { src, alt: '', loading: 'lazy', decoding: 'async' }) : el('span', { className: 'ph' }));
        const title = el('span', { className: 'shelf-title', textContent: a.name });
        if (a.contentRating === 'explicit') title.append(explicitBadge());
        const sub = key === 'other-versions' || key === 'more-by-artist' ? (a.releaseDate || '').slice(0, 4) : a.artistName;
        return actions.wrapCard(el('a', { className: mv ? 'shelf-item mv' : 'shelf-item', href: pagePath(res) },
          cover, title, el('span', { className: 'shelf-sub', textContent: sub || '' })), targetOf(res, country));
      }));
      sections.push(el('section', { className: 'shelf-section' },
        el('h2', { className: 'shelf-heading', textContent: (view.attributes && view.attributes.title) || key }), shelf));
    }
    $('shelves').replaceChildren(...sections);
  }

  function render() {
    renderHero();
    renderTracks();
    renderFooter();
    renderShelves();
    libraryToggle.refresh();
    favoriteToggle.refresh();
  }

  async function loadAlbum() {
    const token = ++loadToken;
    if (!album) showAlert('info', () => t('album.loading'));
    try {
      const l = await AmI18n.catalogLang(country);
      const data = await amp(`/v1/catalog/${country}/albums/${albumId}`, { l, ...ALBUM_PARAMS });
      let next = data.data && data.data[0];
      if (!next) throw new Error('empty response');
      const rel = next.relationships && next.relationships.tracks;
      let list = (rel && rel.data) || [];
      // 超长专辑的曲目分页
      for (let more = rel && rel.next; more;) {
        const page = await amp(more, { l, 'include[songs]': 'artists', 'include[music-videos]': 'artists', 'fields[artists]': 'name,url' });
        list = list.concat(page.data || []);
        more = page.next;
      }
      if (token !== loadToken || signal.aborted) return;

      const attr = next.attributes || {};
      const genreNames = attr.genreNames || [];
      const isJapanese = genreNames.some((g) => /j-pop|anime|japanese|アニメ/i.test(g)) ||
        /[\u3040-\u309F\u30A0-\u30FF]/.test((attr.name || '') + (attr.artistName || ''));

      const isEn = AmI18n.lang === 'en';
      if (isEn) {
        // 英文模式下若源链接来自 cn/hk/tw 导致标题/歌手含汉字，向各区按支持的英文语言码拉取英文名
        if (/[\u4e00-\u9fa5]/.test((attr.name || '') + (attr.artistName || ''))) {
          for (const enSf of ['us', 'gb', 'hk', 'tw', 'cn']) {
            try {
              const enLang = (enSf === 'us' || enSf === 'jp') ? 'en-US' : 'en-GB';
              const enData = await amp(`/v1/catalog/${enSf}/albums/${albumId}`, { l: enLang, ...ALBUM_PARAMS });
              const enAlb = enData?.data?.[0];
              if (enAlb?.attributes) {
                if (enAlb.attributes.name) next.attributes.name = enAlb.attributes.name;
                if (enAlb.attributes.artistName) next.attributes.artistName = enAlb.attributes.artistName;
                const enRel = enAlb.relationships?.tracks;
                let enTracks = (enRel?.data) || [];
                for (let enMore = enRel?.next; enMore;) {
                  const enPage = await amp(enMore, { l: enLang, ...TRACK_PARAMS });
                  enTracks = enTracks.concat(enPage.data || []);
                  enMore = enPage.next;
                }
                const enById = new Map(enTracks.map((ct) => [String(ct.id), ct.attributes]));
                list.forEach((tr, idx) => {
                  const m = enById.get(String(tr.id)) || (enTracks.length === list.length ? enTracks[idx]?.attributes : null);
                  if (m?.name) tr.attributes.name = m.name;
                  if (m?.artistName) tr.attributes.artistName = m.artistName;
                });
                break;
              }
            } catch {}
          }
        }
      } else if (isJapanese && country !== 'jp') {
        try {
          const jpData = await amp(`/v1/catalog/jp/albums/${albumId}`, { l: 'ja', ...ALBUM_PARAMS });
          if (jpData?.data?.[0]?.attributes) {
            next = jpData.data[0];
            const jpRel = next.relationships && next.relationships.tracks;
            if (jpRel?.data?.length) {
              let jpList = jpRel.data.slice();
              for (let jpMore = jpRel.next; jpMore;) {
                const jpPage = await amp(jpMore, { l: 'ja', ...TRACK_PARAMS });
                jpList = jpList.concat(jpPage.data || []);
                jpMore = jpPage.next;
              }
              list = jpList;
            }
          }
        } catch {}
      } else {
        // 中文模式：仅在确属华语专辑/华语歌手时向 ['cn', 'us', 'hk', 'tw'] 补全简体中文专辑名、歌手名与曲目名
        const isGenuineChinese = /[\u4e00-\u9fa5]/.test((attr.name || '') + (attr.artistName || '')) ||
          isChineseArtistAlias(attr.artistName) ||
          isChineseGenre(genreNames) ||
          list.some((tr) => /[\u4e00-\u9fa5]/.test(tr.attributes?.name || '') || /^(zh|cmn|yue)/i.test(tr.attributes?.audioLocale || ''));
        if (isGenuineChinese) {
          const needAlbumZh = !/[\u4e00-\u9fa5]/.test(next.attributes.name || '');
          const needArtistZh = !/[\u4e00-\u9fa5]/.test(next.attributes.artistName || '');
          const needTrackZh = list.some((tr) => !/[\u4e00-\u9fa5]/.test(tr.attributes?.name || ''));
          if (needAlbumZh || needArtistZh || needTrackZh) {
            for (const zhSf of ['cn', 'us', 'hk', 'tw']) {
              try {
                const zhLang = zhSf === 'hk' ? 'zh-Hant-HK' : zhSf === 'tw' ? 'zh-Hant-TW' : 'zh-Hans-CN';
                const zhData = await amp(`/v1/catalog/${zhSf}/albums/${albumId}`, { l: zhLang, ...ALBUM_PARAMS });
                const zhAlb = zhData?.data?.[0];
                if (zhAlb?.attributes) {
                  if (zhAlb.attributes.name && /[\u4e00-\u9fa5]/.test(zhAlb.attributes.name)) {
                    next.attributes.name = toSimplified(zhAlb.attributes.name);
                  }
                  if (zhAlb.attributes.artistName && /[\u4e00-\u9fa5]/.test(zhAlb.attributes.artistName)) {
                    next.attributes.artistName = normalizeArtistName(toSimplified(zhAlb.attributes.artistName));
                  }
                  const zhRel = zhAlb.relationships?.tracks;
                  let zhTracks = (zhRel?.data) || [];
                  for (let zhMore = zhRel?.next; zhMore;) {
                    const zhPage = await amp(zhMore, { l: zhLang, ...TRACK_PARAMS });
                    zhTracks = zhTracks.concat(zhPage.data || []);
                    zhMore = zhPage.next;
                  }
                  if (zhTracks.some((ct) => /[\u4e00-\u9fa5]/.test(ct.attributes?.name || ''))) {
                    const zhById = new Map(zhTracks.map((ct) => [String(ct.id), ct.attributes]));
                    list.forEach((tr, idx) => {
                      const m = zhById.get(String(tr.id)) || (zhTracks.length === list.length ? zhTracks[idx]?.attributes : null);
                      if (m?.name && /[\u4e00-\u9fa5]/.test(m.name)) tr.attributes.name = toSimplified(m.name);
                      if (m?.artistName && /[\u4e00-\u9fa5]/.test(m.artistName)) tr.attributes.artistName = normalizeArtistName(toSimplified(m.artistName));
                    });
                  }
                  if (/[\u4e00-\u9fa5]/.test(next.attributes.name || '') && /[\u4e00-\u9fa5]/.test(next.attributes.artistName || '')) {
                    break;
                  }
                }
              } catch {}
            }
          }
          next.attributes.name = toSimplified(next.attributes.name || '');
          next.attributes.artistName = normalizeArtistName(next.attributes.artistName || '');
          list.forEach((tr) => {
            if (tr.attributes?.name) tr.attributes.name = toSimplified(tr.attributes.name);
            if (tr.attributes?.artistName) tr.attributes.artistName = normalizeArtistName(tr.attributes.artistName);
          });
        }
      }

      album = next;
      tracks = list.filter((track) => track.attributes);
      render();
      // 本地区只上架了部分曲目时（曲目关系里只有能播放的几首，trackCount 不变），提示并给出区域检测
      const total = Math.max(next.attributes.trackCount || 0, tracks.length);
      const ok = tracks.filter(playable).length;
      if (ok < total) showAlert('info', () => t('rc.partialHere', { n: ok, total }), regionAction);
      else showAlert('', '');
      if ($('batch-gofile-btn')) $('batch-gofile-btn').disabled = !tracks.length;
      if ($('batch-dl-btn')) $('batch-dl-btn').disabled = !tracks.length;
    } catch (err) {
      if (token !== loadToken || signal.aborted) return;
      // 多半是本地区没有这张专辑（404）：去其他地区找
      showAlert('error', () => t('album.failed', { msg: err.message }), albumId ? regionAction : null);
    }
  }

  /* ---------- 播放：队列交给播放器（见 player.js），逐首选浏览器能播放的最高音质，播完自动下一首；离开页面后继续 ---------- */
  function entryFor(track) {
    const a = track.attributes;
    return {
      track: track.id,
      country,
      name: a.name,
      artist: a.artistName,
      // 各位艺人的名字与本站艺人页路径，歌词界面用来把艺人行中的名字做成链接
      artists: ((track.relationships && track.relationships.artists && track.relationships.artists.data) || [])
        .filter((artist) => artist.attributes && artist.attributes.name)
        .map((artist) => ({ name: artist.attributes.name, href: pagePath(artist) })),
      album: album.attributes.name,
      href: pagePath(track),
      albumHref: pagePath(album),
      artwork: artUrl(a.artwork || album.attributes.artwork, 600),
      duration: a.durationInMillis || 0,
    };
  }

  /** order：songs() 中的下标，按原顺序；options.shuffle 同时开关随机播放（见 AmPlayer.playQueue） */
  function playOrder(order, pos = 0, options) {
    const list = songs();
    player.playQueue(order.map((i) => entryFor(list[i])), pos, options);
  }

  function playTrack(track) {
    if (player.current && player.current.track === track.id) { player.toggle(); return; }
    const list = songs();
    playOrder(list.map((_, i) => i), list.indexOf(track));
  }

  $('play-all').addEventListener('click', () => playOrder(songs().map((_, i) => i), 0, { shuffle: false }));
  $('shuffle').addEventListener('click', () => {
    const count = songs().length;
    playOrder([...Array(count).keys()], Math.floor(Math.random() * count), { shuffle: true });
  });

  function syncRows(current, playing) {
    for (const [id, { row, playBtn }] of rows) {
      const active = !!current && current.track === id;
      row.classList.toggle('playing', active);
      row.classList.toggle('paused', active && !playing);
      row.classList.toggle('loading', player.pendingTrack === id);
      if (playBtn) playBtn.innerHTML = active && playing ? ICON.pause : ICON.play;
    }
  }
  player.onChange(syncRows);

  $('notes-more').addEventListener('click', () => {
    notesExpanded = !notesExpanded;
    renderHero();
  });

  // 切换语言：名称、简介和货架标题由 amp-api 按语言返回，重新获取
  onLangChange(() => {
    syncRegionCheckBtn();
    renderCustomAlbumI18n();
    renderAlert();
    if (album) render();
    if (albumId) loadAlbum();
  });

  /* ---------- 批量转存至 Gofile 与批量本地下载 ---------- */
  const batchGofileBtn = $('batch-gofile-btn');
  const batchDlBtn = $('batch-dl-btn');
  const batchModal = $('batch-modal');
  const batchModalTitle = $('batch-modal-title');
  const batchModalClose = $('batch-modal-close');
  const batchModalCancel = $('batch-modal-cancel');
  const batchModalConfirm = $('batch-modal-confirm');
  const batchQualitySelect = $('batch-quality-select');
  const batchLyricsFormat = $('batch-lyrics-format');
  const batchSaveLrc = $('batch-save-lrc');
  const batchSaveTtml = $('batch-save-ttml');
  const batchTranslateLyrics = $('batch-translate-lyrics');
  const batchRubyLyrics = $('batch-ruby-lyrics');
  const batchRubyMode = $('batch-ruby-mode');

  if (batchLyricsFormat && localStorage.getItem('am_lyrics_fmt')) {
    batchLyricsFormat.value = localStorage.getItem('am_lyrics_fmt');
  }
  if (batchSaveLrc && localStorage.getItem('am_save_lrc') !== null) {
    batchSaveLrc.checked = localStorage.getItem('am_save_lrc') === 'true';
  }
  if (batchSaveTtml && localStorage.getItem('am_save_ttml') !== null) {
    batchSaveTtml.checked = localStorage.getItem('am_save_ttml') === 'true';
  }
  if (batchTranslateLyrics && localStorage.getItem('am_translate_lyr') !== null) {
    batchTranslateLyrics.checked = localStorage.getItem('am_translate_lyr') === 'true';
  }
  if (batchRubyLyrics && localStorage.getItem('am_ruby_lyr') !== null) {
    batchRubyLyrics.checked = localStorage.getItem('am_ruby_lyr') === 'true';
  }
  if (batchRubyMode && localStorage.getItem('am_ruby_mode') !== null) {
    batchRubyMode.value = localStorage.getItem('am_ruby_mode');
  }

  const batchCard = $('batch-card');
  const batchStatusTitle = $('batch-status-title');
  const batchProgressFill = $('batch-progress-fill');
  const batchStatusDetail = $('batch-status-detail');
  const batchCancelBtn = $('batch-cancel-btn');

  const gofileDialog = $('gofile-dialog');
  const gofileCloseBtn = $('gofile-dialog-close');
  const gofileDoneBtn = $('gofile-done-btn');
  const gofileCopyBtn = $('gofile-copy-btn');
  const gofileLinkInput = $('gofile-link-input');
  const gofileOpenLink = $('gofile-open-link');
  const gofileSongInfo = $('gofile-song-info');

  let currentBatchMode = null;
  let batchAbortController = null;
  let batchRunning = false;

  function renderCustomAlbumI18n() {
    const isEn = AmI18n.lang === 'en';
    if (batchGofileBtn) {
      batchGofileBtn.title = isEn ? 'High-speed transfer full album to Gofile cloud drive' : '使用 VPS 2000M 极速转存全辑至 Gofile 临时网盘 (打包同一文件夹)';
      const gfBtnSpan = batchGofileBtn.querySelector('span');
      if (gfBtnSpan) gfBtnSpan.textContent = isEn ? '☁️ Transfer Album to Gofile' : '☁️ 转存全辑至 Gofile';
    }
    if (batchDlBtn) {
      batchDlBtn.title = isEn ? 'Batch download full album to your device' : '批量下载全辑到本机';
      const dlBtnSpan = batchDlBtn.querySelector('span');
      if (dlBtnSpan) dlBtnSpan.textContent = isEn ? 'Batch Download' : '批量下载';
    }
    if (batchCard && batchCard.hidden) {
      if (batchStatusTitle) batchStatusTitle.textContent = isEn ? '☁️ Transferring album to Gofile...' : '☁️ 正在转存全辑至 Gofile...';
      if (batchStatusDetail) batchStatusDetail.textContent = isEn ? 'Preparing...' : '准备中...';
    }
    if (batchModalTitle && (!batchModal || !batchModal.open)) {
      batchModalTitle.textContent = isEn ? 'Batch Transfer Settings' : '批量处理设置';
    }
    if (batchCancelBtn) batchCancelBtn.textContent = isEn ? 'Cancel' : '取消';
    if (batchModalCancel) batchModalCancel.textContent = isEn ? 'Cancel' : '取消';
    if (batchModalConfirm) batchModalConfirm.textContent = isEn ? 'Start Now' : '立即开始';
    if (batchQualitySelect) {
      const qLabel = batchQualitySelect.previousElementSibling;
      if (qLabel) qLabel.textContent = isEn ? 'Target Audio Quality' : '目标音频规格';
      const opts = batchQualitySelect.options;
      if (opts[0]) opts[0].textContent = isEn ? 'Lossless ALAC (Recommended, 16/24-bit 44.1/48kHz)' : 'Lossless 无损 ALAC (推荐，16/24-bit 44.1/48kHz)';
      if (opts[1]) opts[1].textContent = isEn ? 'Hi-Res Lossless (Up to 24-bit 96/192kHz)' : 'Hi-Res 高解析度无损 (最高 24-bit 96/192kHz)';
      if (opts[2]) opts[2].textContent = isEn ? 'Dolby Atmos (Spatial Audio / EC-3)' : '杜比全景声 Dolby Atmos (空间音频 / EC-3)';
      if (opts[3]) opts[3].textContent = isEn ? 'AAC 256kbps (Compact & Compatible)' : 'AAC 256kbps (体积小，兼容性广)';
    }
    if (batchLyricsFormat) {
      const lyrTitle = batchLyricsFormat.previousElementSibling?.querySelector('span');
      if (lyrTitle) lyrTitle.textContent = isEn ? '📝 Embedded Lyrics Format' : '📝 内嵌歌词格式';
      const tipDiv = batchLyricsFormat.parentElement?.nextElementSibling;
      if (tipDiv) {
        tipDiv.textContent = isEn
          ? '💡 Choose the embedded ©lyr tag format (TTML requires a compatible player); tick below to also save standalone .lrc/.ttml files.'
          : '💡 内嵌格式选择 ©lyr 标签内容（TTML 仅部分播放器可解析）；下方外置歌词可单独下载 .lrc/.ttml，纯音乐或无歌词歌曲自动跳过。';
      }
      const opts = batchLyricsFormat.options;
      if (opts[0]) opts[0].textContent = isEn ? 'LRC Synced Lyrics (Recommended)' : 'LRC 标准同步歌词 (推荐)';
      if (opts[1]) opts[1].textContent = isEn ? 'TTML Word-by-Word Lyrics' : 'TTML 原生逐字歌词';
      if (opts[2]) opts[2].textContent = isEn ? 'Disable Embedded Lyrics' : '关闭内嵌';
    }
    const lrcSpan = batchSaveLrc?.previousElementSibling;
    if (lrcSpan) lrcSpan.textContent = isEn ? 'External Lyrics (.lrc)' : '外置歌词 (.lrc)';
    const ttmlSpan = batchSaveTtml?.previousElementSibling;
    if (ttmlSpan) ttmlSpan.textContent = isEn ? 'External Lyrics (.ttml)' : '外置歌词 (.ttml)';
    if (batchTranslateLyrics) {
      const transSpan = batchTranslateLyrics.previousElementSibling;
      if (transSpan) transSpan.textContent = isEn ? '🇨🇳 Chinese Translation (non-Chinese tracks)' : '🇨🇳 中文翻译歌词 (官方翻译，仅非中文歌)';
      const transLbl = batchTranslateLyrics.closest('label');
      if (transLbl) transLbl.title = isEn ? 'Append Apple Music official Chinese translation (for non-Chinese tracks)' : '附加 Apple Music 官方中文翻译（仅非中文歌曲生效）';
    }
    if (batchRubyMode) {
      const rubySpan = batchRubyMode.parentElement;
      if (rubySpan && rubySpan.firstChild && rubySpan.firstChild.nodeType === 3) {
        rubySpan.firstChild.nodeValue = isEn ? 'Ruby (Japanese Lyrics) ' : '注音 (日文歌词) ';
      }
      const rubyLbl = batchRubyMode.closest('label');
      if (rubyLbl) rubyLbl.title = isEn ? 'Append phonetic guide below Japanese lyrics (Romaji or Hiragana)' : '在每句日文下方附加注音（Apple Music 官方罗马音，可选转为平假名；仅日文歌生效）';
      const opts = batchRubyMode.options;
      if (opts[0]) opts[0].textContent = isEn ? 'Romaji' : '罗马音';
      if (opts[1]) opts[1].textContent = isEn ? 'Hiragana' : '平假名';
    }
    const zipPackContainer = $('batch-zip-pack-container');
    if (zipPackContainer) {
      const spans = zipPackContainer.querySelectorAll('span');
      if (spans[0]) spans[0].textContent = isEn ? '📦 Package as Single .zip Archive' : '📦 打包为单 .zip 压缩包上传';
      if (spans[1]) spans[1].textContent = isEn ? 'Recommended' : '推荐';
      const desc = zipPackContainer.querySelector('div > div:nth-child(2)');
      if (desc) desc.textContent = isEn ? 'Bundle all tracks and lyrics into a single one-click ZIP on Gofile' : '将整辑歌曲与歌词一键打包，Gofile 单击即可全辑下载';
    }
    const hintEl = $('batch-modal-hint');
    if (hintEl && (!batchModal || !batchModal.open)) {
      hintEl.textContent = isEn
        ? '💡 Both cloud transfer and local batch download share the daily quota (200 tracks/IP/day). Remaining quota is checked before starting.'
        : '💡 云端转存与本机批量下载均计入每日转存配额（200 首/IP/天；本机下载消耗服务器出站带宽）。开始前会自动检查剩余配额，不足时直接拦截。';
    }
    if (gofileDialog) {
      const h3 = gofileDialog.querySelector('h3');
      if (h3) h3.textContent = isEn ? 'Gofile Transfer Complete' : 'Gofile 转存完成';
      if (gofileCloseBtn) gofileCloseBtn.setAttribute('aria-label', isEn ? 'Close' : '关闭');
      const linkCaption = gofileLinkInput?.parentElement?.previousElementSibling;
      if (linkCaption) linkCaption.textContent = isEn ? 'SHARE LINK' : '在线分享链接';
      const openSpan = gofileOpenLink?.querySelector('span');
      if (openSpan) openSpan.textContent = isEn ? 'Open Page' : '打开页面';
      if (gofileDoneBtn) gofileDoneBtn.textContent = isEn ? 'Done' : '完成';
      if (gofileCopyBtn && gofileCopyBtn.textContent !== '已复制!' && gofileCopyBtn.textContent !== 'Copied!') {
        gofileCopyBtn.textContent = isEn ? 'Copy Link' : '复制链接';
      }
      const footerNote = gofileDialog.querySelector('div[style*="margin-top:14px"]');
      if (footerNote) {
        footerNote.textContent = isEn
          ? '⚡ No-login high-speed cloud share · Unthrottled download · Auto-expires after inactivity'
          : '⚡ 免登录高速临时网盘 · 无下载限速 · 长期无访问后自动过期';
      }
    }
  }
  renderCustomAlbumI18n();

  batchCloseDialogs();
  function batchCloseDialogs() {
    gofileCloseBtn?.addEventListener('click', () => gofileDialog.close());
    gofileDoneBtn?.addEventListener('click', () => gofileDialog.close());
    gofileCopyBtn?.addEventListener('click', async () => {
      const isEn = AmI18n.lang === 'en';
      try {
        await navigator.clipboard.writeText(gofileLinkInput.value);
        gofileCopyBtn.textContent = isEn ? 'Copied!' : '已复制!';
        setTimeout(() => { if (gofileCopyBtn) gofileCopyBtn.textContent = isEn ? 'Copy Link' : '复制链接'; }, 2000);
        toast(isEn ? 'Copied Gofile share link' : '已复制 Gofile 分享链接');
      } catch {
        gofileLinkInput.select();
        document.execCommand('copy');
        toast(isEn ? 'Copied link' : '已复制链接');
      }
    });

    batchModalClose?.addEventListener('click', () => batchModal.close());
    batchModalCancel?.addEventListener('click', () => batchModal.close());
    batchCancelBtn?.addEventListener('click', () => {
      if (batchAbortController) {
        batchAbortController.abort();
        toast(AmI18n.lang === 'en' ? 'Cancelling batch task...' : '已请求取消批量任务');
      }
    });
  }

  const batchZipPack = $('batch-zip-pack');
  const batchZipPackContainer = $('batch-zip-pack-container');
  const batchModalHint = $('batch-modal-hint');

  batchGofileBtn?.addEventListener('click', () => {
    const isEn = AmI18n.lang === 'en';
    if (batchRunning) {
      toast(isEn ? 'A batch task is already running' : '当前已有批量任务正在进行，请先等待完成或取消');
      return;
    }
    renderCustomAlbumI18n();
    currentBatchMode = 'gofile';
    if (batchModalTitle) batchModalTitle.textContent = isEn ? '☁️ Transfer Album to Gofile (2000M High-Speed)' : '☁️ 转存全辑至 Gofile (VPS 2000M 极速)';
    if (batchZipPackContainer) batchZipPackContainer.hidden = false;
    if (batchModalHint) batchModalHint.innerHTML = isEn
      ? '💡 Gofile cloud transfer counts toward the daily quota (200 tracks/IP/day). Remaining quota is checked automatically before starting.'
      : '💡 Gofile 云端转存计入每日转存配额（200 首/IP/天）。开始前会自动检查剩余配额，不足时直接拦截。';
    batchModal?.showModal();
  });

  batchDlBtn?.addEventListener('click', () => {
    const isEn = AmI18n.lang === 'en';
    if (batchRunning) {
      toast(isEn ? 'A batch task is already running' : '当前已有批量任务正在进行，请先等待完成或取消');
      return;
    }
    renderCustomAlbumI18n();
    currentBatchMode = 'local';
    if (batchModalTitle) batchModalTitle.textContent = isEn ? '📥 Batch Download Album to Device' : '📥 批量下载全辑到本机';
    if (batchZipPackContainer) batchZipPackContainer.hidden = true;
    if (batchModalHint) batchModalHint.innerHTML = isEn
      ? '💡 Browser-side decryption & local download also shares the daily 200-track quota.'
      : '💡 本机批量下载在浏览器内解密并保存，同样计入每日转存配额（消耗服务器出站带宽）。';
    batchModal?.showModal();
  });

  batchModalConfirm?.addEventListener('click', () => {
    if (batchRunning) {
      toast(AmI18n.lang === 'en' ? 'A batch task is already running' : '当前已有批量任务正在进行，请先等待完成或取消');
      batchModal?.close();
      return;
    }
    batchModal?.close();
    const q = batchQualitySelect ? batchQualitySelect.value : 'Lossless';
    const lyricsFormat = batchLyricsFormat ? batchLyricsFormat.value : 'lrc';
    const embedLyrics = lyricsFormat !== 'off';
    const saveFormats = [];
    if (batchSaveLrc?.checked) saveFormats.push('lrc');
    if (batchSaveTtml?.checked) saveFormats.push('ttml');
    const translateLyrics = batchTranslateLyrics ? batchTranslateLyrics.checked : false;
    const ruby = batchRubyLyrics ? batchRubyLyrics.checked : false;
    const rubyMode = batchRubyMode ? batchRubyMode.value : 'roman';
    const isZip = batchZipPack ? batchZipPack.checked : true;

    localStorage.setItem('am_lyrics_fmt', lyricsFormat);
    localStorage.setItem('am_save_lrc', String(batchSaveLrc?.checked || false));
    localStorage.setItem('am_save_ttml', String(batchSaveTtml?.checked || false));
    localStorage.setItem('am_translate_lyr', String(translateLyrics));
    localStorage.setItem('am_ruby_lyr', String(ruby));
    localStorage.setItem('am_ruby_mode', rubyMode);

    if (currentBatchMode === 'gofile') {
      runBatchGofile(q, embedLyrics, saveFormats, lyricsFormat, isZip, translateLyrics, ruby, rubyMode);
    } else {
      runBatchLocal(q, embedLyrics, saveFormats, lyricsFormat, translateLyrics, ruby, rubyMode);
    }
  });

  async function runBatchGofile(quality, embedLyrics, saveFormats, lyricsFormat, isZip = true, translateLyrics = false, ruby = false, rubyMode = 'roman') {
    const dlTracks = songs();
    if (!dlTracks.length) return;
    const isEn = AmI18n.lang === 'en';
    if (batchRunning) {
      toast(isEn ? 'A batch task is already running' : '当前已有批量任务正在进行，请先等待完成或取消');
      return;
    }
    batchRunning = true;
    try {

    // 前置配额预检查：剩余配额不足以覆盖整辑曲目时直接拦截，避免逐首打到撞墙浪费服务器资源
    try {
      const quotaRes = await fetch('/api/quota', { signal: AbortSignal.timeout(8000) });
      const quotaJson = await quotaRes.json();
      if (quotaJson.status === 'ok' && quotaJson.data && !quotaJson.data.unlimited) {
        const remaining = quotaJson.data.remaining;
        if (remaining < dlTracks.length) {
          toast(isEn
            ? `⚠️ Daily quota insufficient: this album has ${dlTracks.length} tracks, only ${remaining} left today (resets at 00:00 UTC+8)`
            : `⚠️ 今日转存配额不足：本专辑共 ${dlTracks.length} 首，今日仅剩 ${remaining} 首。请明日北京时间 00:00 后重试或缩小范围`);
          console.warn(`[Batch] 前置配额拦截: 专辑 ${dlTracks.length} 首 > 剩余 ${remaining} 首`);
          return;
        }
      }
    } catch (err) {
      console.warn('[Batch] 配额预检查失败(继续):', err.message);
    }

    batchAbortController = new AbortController();
    // SPA 切走页面时立刻中止批量任务：否则后台会继续抓取/解密/触发浏览器下载
    if (signal.aborted) batchAbortController.abort();
    else signal.addEventListener('abort', () => { try { batchAbortController?.abort(); } catch {} }, { once: true });
    const batchSig = batchAbortController.signal;

    if (batchCard) batchCard.hidden = false;
    const albumTitle = album.attributes.name;
    const artistName = album.attributes.artistName;
    if (batchStatusTitle) batchStatusTitle.textContent = isZip
      ? (isEn ? `📦 Packaging "${albumTitle}" into .zip archive...` : `📦 正在极速打包压缩《${albumTitle}》全辑为 .zip...`)
      : (isEn ? `☁️ Transferring "${albumTitle}" to Gofile via VPS...` : `☁️ 正在通过 VPS 极速转存《${albumTitle}》至 Gofile...`);
    if (batchProgressFill) batchProgressFill.style.width = '0%';
    if (batchStatusDetail) batchStatusDetail.textContent = isEn ? `Preparing (${dlTracks.length} tracks)...` : `准备开始 (共 ${dlTracks.length} 首歌曲)...`;

    const batchSessionId = isZip ? `album_${albumId || Date.now()}_${Date.now()}` : null;
    const zipFilename = `${normalizeArtistName(artistName)} - ${toSimplified(albumTitle)} [${quality}].zip`;
    const BATCH_CONCURRENCY = 3;
    // 整单额度由服务端在下单时一次性预留；首个请求携带整单曲目数，避免逐首扣费导致中途才喊停
    let quotaTracksPending = dlTracks.length;
    let parentFolder = null;
    let guestToken = null;
    let finalDownloadPage = null;
    let successCount = 0;
    let failedCount = 0;
    const failedTracks = [];
    let lastTrackError = '';
    let finishedCount = 0;
    let batchAbortReason = null;
    let finalizeError = null;

    const albAttr = (album && album.attributes) || {};

    const processSingleTrack = async (t, index) => {
      if (batchSig.aborted) return;
      const attr = t.attributes || {};
      const songTitle = attr.name || (isEn ? 'Unknown Track' : '未知曲目');
      try {
        const coverUrl = artUrl(attr.artwork || albAttr.artwork, 1400);
        const quotaTracks = quotaTracksPending;
        quotaTracksPending = 0;
        const resp = await fetch('/api/cloud-transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            adamId: t.id,
            quality,
            folderId: parentFolder,
            token: guestToken,
            batchId: batchSessionId,
            quotaTracks: quotaTracks || undefined,
            isLastTrack: false,
            zipFilename,
            meta: {
              title: attr.name,
              artist: attr.artistName || artistName,
              album: albumTitle,
              albumArtist: artistName,
              date: attr.releaseDate || albAttr.releaseDate,
              genre: (attr.genreNames && attr.genreNames[0]) || (albAttr.genreNames && albAttr.genreNames[0]) || '',
              composer: attr.composerName || '',
              copyright: albAttr.copyright || '',
              trackNumber: attr.trackNumber || (index + 1),
              totalTracks: dlTracks.length,
              discNumber: attr.discNumber || 1,
              totalDiscs: 1,
              coverUrl
            },
            embedLyrics,
            lyricsFormat: (lyricsFormat === 'ttml' || lyricsFormat === 'lrc') ? lyricsFormat : 'lrc',
            saveLyricsFormats: saveFormats.length ? saveFormats : undefined,
            saveLrc: saveFormats.length > 0,
            translateLyrics,
            ruby,
            rubyMode,
            lang: AmI18n.lang || 'zh'
          }),
          signal: batchSig
        });
        const resJson = await resp.json().catch(() => ({}));
        if (resp.ok && resJson.status === 'ok' && resJson.data) {
          if (resJson.data.folderId && !parentFolder) parentFolder = resJson.data.folderId;
          if (resJson.data.guestToken && !guestToken) guestToken = resJson.data.guestToken;
          if (resJson.data.downloadPage) finalDownloadPage = resJson.data.downloadPage;
          successCount++;
        } else if (
          (resp.status === 429 && resJson.errorCode !== 'UPSTREAM_RATE_LIMITED') ||
          /配额|上限|quota/i.test(resJson.error || '')
        ) {
          // 配额不足：立即中止整批，明确报错（不留着继续跑浪费资源）
          const msg = resJson.error || (isEn ? 'Daily transfer quota exceeded' : '今日转存配额不足');
          batchAbortReason = msg;
          batchAbortController.abort();
          toast(`⚠️ ${msg}`);
          console.warn(`[Batch] 配额不足中止批量: ${msg}`);
          return;
        } else {
          // 失败曲目收集后随 finalize 上交，服务端在包内生成 error.log
          failedCount++;
          lastTrackError = formatParseError(resp.status, { ...resJson, msg: resJson.error || resJson.msg });
          failedTracks.push({
            title: songTitle,
            artist: attr.artistName || artistName,
            album: albumTitle,
            error: lastTrackError,
            adamId: t.id
          });
          console.warn(`[Batch] 曲目《${songTitle}》转存失败:`, lastTrackError);
        }
      } catch (err) {
        if (!batchSig.aborted) {
          failedCount++;
          lastTrackError = err.message || 'Unknown error';
          failedTracks.push({
            title: songTitle,
            artist: attr.artistName || artistName,
            album: albumTitle,
            error: lastTrackError,
            adamId: t.id
          });
          console.warn(`[Batch] 曲目《${songTitle}》转存异常:`, err.message);
        }
      } finally {
        finishedCount++;
        const pct = Math.floor((finishedCount / dlTracks.length) * (isZip ? 90 : 100));
        if (batchProgressFill) batchProgressFill.style.width = `${pct}%`;
        if (batchStatusDetail) {
          batchStatusDetail.textContent = isEn
            ? `⚡ [3-thread parallel] Ready (${finishedCount}/${dlTracks.length}) tracks...`
            : `⚡ [3 线程并行加速] 已就绪 (${finishedCount}/${dlTracks.length}) 首曲目...`;
        }
      }
    };

    // 1. 若非单 ZIP 模式，顺序初始化网盘目录直到成功拿到 folderId，防首曲失败时并发建出多个目录
    let startIndex = 0;
    if (!isZip && dlTracks.length > 0) {
      while (startIndex < dlTracks.length && !parentFolder && !batchSig.aborted) {
        if (batchStatusDetail) batchStatusDetail.textContent = isEn
          ? `(${startIndex + 1}/${dlTracks.length}) Initializing cloud folder...`
          : `(${startIndex + 1}/${dlTracks.length}) 正在初始化网盘文件夹...`;
        await processSingleTrack(dlTracks[startIndex], startIndex);
        startIndex++;
      }
    }

    // 2. 启动 3 线程并发工作池并行拉取转存
    let nextTrackIdx = startIndex;
    const worker = async () => {
      while (nextTrackIdx < dlTracks.length && !batchSig.aborted) {
        const cur = nextTrackIdx++;
        await processSingleTrack(dlTracks[cur], cur);
      }
    };

    const workerCount = Math.min(BATCH_CONCURRENCY, Math.max(0, dlTracks.length - startIndex));
    const workerPromises = [];
    for (let w = 0; w < workerCount; w++) {
      workerPromises.push(worker());
    }
    await Promise.all(workerPromises);

    if (batchSig.aborted && isZip && batchSessionId) {
      try {
        await fetch('/api/batch/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batchId: batchSessionId }),
          signal: AbortSignal.timeout(5000)
        });
      } catch {}
    }

    // 3. 若为 ZIP 模式且全部曲目已就绪，触发最终一键极速打包与直传
    if (isZip && !batchSig.aborted && successCount > 0) {
      if (batchProgressFill) batchProgressFill.style.width = '92%';
      if (batchStatusDetail) batchStatusDetail.textContent = isEn
        ? 'All tracks ready, packaging ZIP archive and uploading to Gofile...'
        : `所有曲目已就绪，正在生成 ZIP 压缩包并极速直传 Gofile...`;
      // 同 playlist：不跟随 batchSig，避免用户取消时把已在跑的打包上传半途掐断
      let finalizeOk = false;
      try {
        const finResp = await fetch('/api/cloud-transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            finalizeBatch: true,
            batchId: batchSessionId,
            zipFilename,
            quality,
            folderId: parentFolder,
            token: guestToken,
            lang: AmI18n.lang || 'zh',
            // 失败曲目清单：服务端据此在压缩包内生成 error.log（全部成功则不生成）
            failedTracks: failedTracks.length ? failedTracks : undefined,
            meta: { album: albumTitle }
          })
        });
        const finJson = await finResp.json().catch(() => ({}));
        if (finResp.ok && finJson.status === 'ok' && finJson.data) {
          if (finJson.data.downloadPage) finalDownloadPage = finJson.data.downloadPage;
          if (finJson.data.folderId) parentFolder = finJson.data.folderId;
          if (finJson.data.guestToken) guestToken = finJson.data.guestToken;
          finalizeOk = true;
        } else {
          finalizeError = formatParseError(finResp.status, { ...finJson, msg: finJson.error || finJson.msg });
        }
      } catch (err) {
        finalizeError = err.message;
        console.warn('[Batch] 全辑 ZIP 打包直传请求中断，稍后补查结果:', err.message);
      }

      // 结果未知：用 batchId 向服务端补查（服务端留档 2 小时）；切页或取消时立刻中止轮询
      if (!finalizeOk && !finalDownloadPage) {
        if (batchStatusDetail) batchStatusDetail.textContent = isEn ? 'Verifying cloud upload result...' : '正在确认云端结果...';
        for (let attempt = 0; attempt < 6; attempt++) {
          if (signal.aborted || batchSig.aborted) break;
          if (attempt > 0) {
            const waited = await sleepWithSignals(15000, signal, batchSig);
            if (!waited || signal.aborted || batchSig.aborted) break;
          }
          const reqAbort = combineAbortSignals(10000, signal, batchSig);
          try {
            const q = await fetch(`/api/cloud-transfer-result?batchId=${encodeURIComponent(batchSessionId)}`, {
              signal: reqAbort.signal
            });
            const qj = await q.json().catch(() => ({}));
            if (q.ok && qj.status === 'ok' && qj.data) {
              if (qj.data.downloadPage) finalDownloadPage = qj.data.downloadPage;
              if (qj.data.folderId) parentFolder = qj.data.folderId;
              if (qj.data.guestToken) guestToken = qj.data.guestToken;
              finalizeError = null;
              console.log('[Batch] 补查成功，已取回云端链接');
              break;
            }
          } catch {} finally {
            reqAbort.cleanup();
          }
        }
      }
    }

    if (batchProgressFill) batchProgressFill.style.width = '100%';
    // 成功后保留卡片（用户切回来仍能看到结果），仅用户主动取消时收起
    if (batchSig.aborted) {
      setTimeout(() => { if (batchCard) batchCard.hidden = true; }, 1500);
    }

    if (batchSig.aborted) {
      toast(batchAbortReason ? `⚠️ ${batchAbortReason}` : (isEn ? 'Batch transfer cancelled' : '已取消批量转存'));
      return;
    }

    const shareUrl = finalDownloadPage || (parentFolder ? `https://gofile.io/d/${parentFolder}` : '');
    if (shareUrl) {
      toast(isZip
        ? (isEn ? '🎉 Album packaged & uploaded to Gofile!' : '🎉 全辑已成功压缩并转存至 Gofile！')
        : (isEn ? `🎉 Album transfer complete! ${successCount}/${dlTracks.length} tracks` : `🎉 全辑转存完成！共 ${successCount}/${dlTracks.length} 首曲目`));
      renderCustomAlbumI18n();
      if (gofileLinkInput) gofileLinkInput.value = shareUrl;
      if (gofileOpenLink) gofileOpenLink.href = shareUrl;
      if (gofileSongInfo) {
        const failNote = failedCount
          ? (isEn ? `, ${failedCount} unavailable (see _INTERNAL_error.log.txt inside archive)` : `，${failedCount} 首未收录（详见压缩包内 _INTERNAL_error.log.txt）`)
          : '';
        gofileSongInfo.textContent = isZip
          ? (isEn
              ? `Successfully packaged "${albumTitle}" into: ${zipFilename} (${successCount} tracks${saveFormats.length ? ' & lyrics' : ''}${failNote})`
              : `已成功将《${albumTitle}》打包压缩为单文件：${zipFilename} (${successCount} 首完整曲目${saveFormats.length ? '与歌词' : ''}${failNote})`)
          : (isEn
              ? `Successfully uploaded "${albumTitle}" (${successCount} tracks) to Gofile folder${failNote}`
              : `已成功将《${albumTitle}》(${successCount} 首歌曲) 归集至同一 Gofile 文件夹${failNote}`);
      }
      if (gofileCopyBtn) gofileCopyBtn.textContent = isEn ? 'Copy Link' : '复制链接';
      gofileDialog?.showModal();
    } else if (finalizeError) {
      // 保留失败原因在卡片上，不只靠 2.6 秒的 toast
      if (batchStatusTitle) batchStatusTitle.textContent = isEn ? '⚠️ Transfer Incomplete' : '⚠️ 转存未完成';
      if (batchStatusDetail) batchStatusDetail.textContent = finalizeError;
      toast(isEn ? `⚠️ Transfer failed: ${finalizeError}` : `⚠️ 转存失败：${finalizeError}`);
    } else if (lastTrackError && successCount === 0) {
      if (batchStatusTitle) batchStatusTitle.textContent = isEn ? '⚠️ Transfer Incomplete' : '⚠️ 转存未完成';
      if (batchStatusDetail) batchStatusDetail.textContent = lastTrackError;
      toast(isEn ? `⚠️ Transfer failed: ${lastTrackError}` : `⚠️ 转存失败：${lastTrackError}`);
    } else {
      if (batchStatusTitle) batchStatusTitle.textContent = isEn ? '⚠️ Transfer Incomplete' : '⚠️ 转存未完成';
      if (batchStatusDetail) batchStatusDetail.textContent = isEn ? 'Could not create Gofile link, please retry later' : '未能创建网盘链接，请稍后重试';
      toast(isEn ? 'Transfer failed: could not create Gofile link' : '转存失败，未能创建网盘链接');
    }
    } finally {
      batchRunning = false;
      batchAbortController = null;
    }
  }

  async function runBatchLocal(quality, embedLyrics, saveFormats, lyricsFormat, translateLyrics = false, ruby = false, rubyMode = 'roman') {
    const dlTracks = songs();
    if (!dlTracks.length) return;
    const isEn = AmI18n.lang === 'en';
    if (batchRunning) {
      toast(isEn ? 'A batch task is already running' : '当前已有批量任务正在进行，请先等待完成或取消');
      return;
    }
    batchRunning = true;
    try {

    // 本机批量下载同样消耗 VPS 出站带宽，预先扣除整批配额；失败或取消时按 reservationId 退回未下载曲目额度
    let quotaReservationId = null;
    try {
      const consumeRes = await fetch('/api/quota/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tracks: dlTracks.length, lang: AmI18n.lang || 'zh' }),
        signal: AbortSignal.timeout(8000)
      });
      if (consumeRes.status === 429) {
        const errJson = await consumeRes.json().catch(() => null);
        toast(errJson?.error || (isEn ? '⚠️ Daily transfer quota insufficient for batch download' : '⚠️ 今日转存配额不足，无法进行本机批量下载'));
        return;
      }
      if (!consumeRes.ok) throw new Error(isEn ? `Quota check failed: HTTP ${consumeRes.status}` : `配额预扣失败: HTTP ${consumeRes.status}`);
      const consumeJson = await consumeRes.json().catch(() => null);
      quotaReservationId = consumeJson?.data?.reservationId || null;
    } catch (err) {
      toast(isEn ? `⚠️ Quota check failed: ${err.message}` : `⚠️ 配额预扣失败: ${err.message}`);
      return;
    }

    batchAbortController = new AbortController();
    // SPA 切走页面时立刻中止批量任务：否则后台会继续抓取/解密/触发浏览器下载
    if (signal.aborted) batchAbortController.abort();
    else signal.addEventListener('abort', () => { try { batchAbortController?.abort(); } catch {} }, { once: true });
    const batchSig = batchAbortController.signal;

    if (batchCard) batchCard.hidden = false;
    if (batchStatusTitle) batchStatusTitle.textContent = isEn
      ? `📥 Batch downloading "${album.attributes.name}" to device...`
      : `📥 正在批量下载《${album.attributes.name}》到本机...`;
    if (batchProgressFill) batchProgressFill.style.width = '0%';

    let okCount = 0;
    let failCount = 0;
    const failReasons = [];
    for (let i = 0; i < dlTracks.length; i++) {
      if (batchSig.aborted) break;
      const t = dlTracks[i];
      const attr = t.attributes || {};
      const songTitle = attr.name || (isEn ? 'Unknown Track' : '未知曲目');
      const pct = Math.floor((i / dlTracks.length) * 100);
      if (batchProgressFill) batchProgressFill.style.width = `${pct}%`;
      if (batchStatusDetail) batchStatusDetail.textContent = isEn
        ? `(${i + 1}/${dlTracks.length}) Decrypting & downloading "${songTitle}"...`
        : `(${i + 1}/${dlTracks.length}) 正在解密下载《${songTitle}》...`;

      try {
        const parseRes = await fetch(`/parse/song/${t.id}`, { signal: batchSig });
        const parseData = await parseRes.json().catch(() => ({}));
        const variants = Array.isArray(parseData.variants) ? parseData.variants : [];
        if (!parseRes.ok || !parseData.masterUrl || !variants.length) {
          failReasons.push({
            title: songTitle,
            artist: attr.artistName || '',
            reason: formatParseError(parseRes.status, parseData, { isMv: false })
          });
          continue;
        }

        const selected = selectBestVariant(variants, quality);
        if (!selected) {
          failReasons.push({
            title: songTitle,
            artist: attr.artistName || '',
            reason: formatParseError(parseRes.status, parseData, { isMv: false })
          });
          continue;
        }

        // 曲目 M4A 名称：优先用逐曲元数据（含华语名补全），失败退回专辑信息
        const base = (parseData.masterUrl || '').replace(/[^\/]+$/, '');
        const m3u8Url = base + selected.uri;
        let songMeta = null;
        try {
          songMeta = await fetchSongMeta(t.id, { country, simplify: toSimplified });
        } catch {}
        if (!songMeta) {
          songMeta = {
            title: toSimplified(songTitle),
            artist: normalizeArtistName(attr.artistName || album.attributes.artistName || ''),
            album: toSimplified(album.attributes.name || ''),
            albumArtist: normalizeArtistName(album.attributes.artistName || ''),
            trackNumber: attr.trackNumber,
            totalTracks: dlTracks.length,
            discNumber: attr.discNumber || 1,
            totalDiscs: 1,
            artwork: album.attributes.artwork?.url
              ? album.attributes.artwork.url.replace('{w}', 600).replace('{h}', 600).replace('{c}', 'bb').replace('{f}', 'jpg')
              : '',
            isChinese: false,
            hasLyrics: attr.hasLyrics,
          };
        } else if (songMeta.hasLyrics === undefined && attr.hasLyrics !== undefined) {
          songMeta.hasLyrics = attr.hasLyrics;
        }

        const normArtist = normalizeArtistName(songMeta.artist || attr.artistName || '');
        const cleanArtist = normArtist.replace(/[\\/:*?"<>|]+/g, '_').trim();
        const cleanTitle = toSimplified(songMeta.title || songTitle).replace(/[\\/:*?"<>|]+/g, '_').trim();
        const fileName = `${cleanArtist ? cleanArtist + ' - ' : ''}${cleanTitle}.m4a`;

        // 浏览器端解密 + 标签/封面/歌词注入（与单曲页同一实现）
        const dl = await downloadDecryptedTrack({
          variant: selected,
          meta: songMeta,
          m3u8Url,
          trackId: t.id,
          lyricsOpts: { embedMode: lyricsFormat, saveFormats, translateOn: translateLyrics, rubyOn: ruby, rubyMode },
          simplify: toSimplified,
          signal: batchSig,
        });

        saveBlob(dl.blob, fileName);

        // 可选保存独立外挂歌词文件（按 saveFormats 多格式；无歌词则跳过）
        const lyricsData = dl.lyricsData;
        if (saveFormats.length && lyricsData && lyricsData.hasLyrics) {
          const stem = `${cleanArtist ? cleanArtist + ' - ' : ''}${cleanTitle}`;
          if (saveFormats.includes('lrc') && lyricsData.lrc) {
            saveTextFile(lyricsData.lrc, `${stem}.lrc`);
          }
          if (saveFormats.includes('ttml') && lyricsData.ttml) {
            saveTextFile(lyricsData.ttml, `${stem}.ttml`, 'application/xml;charset=utf-8');
          }
        }

        okCount++;
        await new Promise(r => setTimeout(r, 1200));
      } catch (err) {
        if (batchSig.aborted) break;
        failReasons.push({ title: songTitle, artist: attr.artistName || '', reason: err.message || '未知错误' });
        console.warn(`[Batch DL] 下载《${songTitle}》失败:`, err.message);
      }
    }

    if (quotaReservationId && okCount < dlTracks.length) {
      const refundCount = dlTracks.length - okCount;
      try {
        await fetch('/api/quota/refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reservationId: quotaReservationId, tracks: refundCount }),
          signal: AbortSignal.timeout(5000)
        });
      } catch {}
    }

    if (batchProgressFill) batchProgressFill.style.width = '100%';
    setTimeout(() => { if (batchCard) batchCard.hidden = true; }, 1500);

    if (batchSig.aborted) {
      toast(isEn ? 'Batch download cancelled' : '已取消批量下载');
      return;
    }
    failCount = failReasons.length;
    if (!failCount) {
      toast(isEn ? '🎉 Batch album download complete!' : '🎉 全辑批量下载完成！');
      return;
    }
    // 逐首明确告知失败原因，而不是只报一个总数
    const brief = failReasons
      .slice(0, 3)
      .map((f) => isEn ? `"${f.title}" (${f.reason})` : `《${f.title}》(${f.reason})`)
      .join(isEn ? '; ' : '；');
    toast(isEn
      ? `⚠️ ${okCount} succeeded, ${failReasons.length} failed: ${brief}${failReasons.length > 3 ? '…' : ''}`
      : `⚠️ 成功 ${okCount} 首，失败 ${failReasons.length} 首：${brief}${failReasons.length > 3 ? '…' : ''}`);
    // 完整清单写到页内常驻提示条（不会被 Toast 2.6 秒自动吞掉）
    const lines = failReasons.map((f, idx) => isEn
      ? `${idx + 1}. "${f.title}"${f.artist ? ' - ' + f.artist : ''}: ${f.reason}`
      : `${idx + 1}. 《${f.title}》${f.artist ? ' - ' + f.artist : ''}：${f.reason}`);
    showAlert('error', () => isEn
      ? `Local download finished: ${okCount} succeeded, ${failReasons.length} failed\n${lines.join('\n')}`
      : `本机下载完成：成功 ${okCount} 首，失败 ${failReasons.length} 首\n${lines.join('\n')}`);
    console.warn('[Batch DL] 失败明细:', failReasons);
    } finally {
      batchRunning = false;
      batchAbortController = null;
    }
  }

  if (!albumId) {
    showAlert('error', () => t('album.badId'));
  } else {
    loadAlbum();
    AmDecrypt.collectGarbage();
  }
}
