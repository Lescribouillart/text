// ─── Lecteur YouTube custom ─────────────────────────────────────────────────
// Ce fichier gère entièrement le lecteur de musique intégré (style SoundCloud).
// Il dépend de l'API IFrame YouTube chargée dans index.html.

var ytPlayer      = null;
var ytPlayerReady = false;
var currentTrackIndex = 0;
var localAudioPlayer = null;
var youtubeProgressTimer = null;

var _defaultTracks = [];
var _legacyDefaultTracks = [
    'XSXEaikz0Bc',
    'blAFxjhg62k'
];
var tracks = (function() {
    try {
        var saved = localStorage.getItem('scribouillart_tracks');
        if (!saved) return _defaultTracks.slice();

        var parsed = JSON.parse(saved);
        if (!Array.isArray(parsed)) return _defaultTracks.slice();
        if (parsed.length === 0) return [];

        var cleaned = parsed.filter(function(track) {
            if (!track || !track.type || track.type !== 'local') return true;
            return !(track.url && typeof track.url === 'string' && track.url.indexOf('blob:') === 0);
        });

        var isLegacyDefaults = cleaned.length === _legacyDefaultTracks.length && cleaned.every(function(track, index) {
            return track && track.id === _legacyDefaultTracks[index];
        });

        if (isLegacyDefaults) {
            localStorage.removeItem('scribouillart_tracks');
            return _defaultTracks.slice();
        }

        if (cleaned.length !== parsed.length) {
            tracks = cleaned;
            _saveTracks();
        }

        return cleaned;
    } catch(e) { return _defaultTracks.slice(); }
})();

function _saveTracks() {
    try {
        localStorage.setItem('scribouillart_tracks', JSON.stringify(tracks.map(function(track) {
            if (!track || track.type !== 'local') return track;
            var safe = Object.assign({}, track);
            delete safe.url;
            return safe;
        })));
    } catch(e) {}
}

function _normalizeTrackForAccount(track, index) {
    var safeTrack = track || {};
    return {
        id: String(safeTrack.id || 'track-' + (index + 1)),
        title: String(safeTrack.title || 'Untitled track'),
        type: safeTrack.type === 'local' ? 'local' : 'youtube',
        source: safeTrack.type === 'local' ? 'local' : 'youtube',
        url: safeTrack.type === 'local' ? null : (safeTrack.url || null),
        thumb: safeTrack.thumb || null,
        sortOrder: Number(index),
        createdAt: safeTrack.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
}

function isEnglishUi() {
    try {
        var settings = JSON.parse(localStorage.getItem('textplaystore_settings') || '{}');
        return settings.language === 'en' || document.documentElement.lang === 'en';
    } catch (error) {
        return document.documentElement.lang === 'en';
    }
}

async function syncUserTracksToAccount({ silent } = {}) {
    var client = window.noteSupabase;
    if (!client) {
        if (!silent) window.alert(isEnglishUi() ? 'Supabase is not initialized.' : 'Supabase n’est pas initialisé.');
        return;
    }

    var sessionResponse = await client.auth.getSession();
    var session = sessionResponse && sessionResponse.data ? sessionResponse.data.session : null;
    if (!session || !session.access_token) {
        if (!silent) window.alert(isEnglishUi() ? 'You must be logged in to sync tracks.' : 'Vous devez être connecté pour synchroniser les pistes.');
        return;
    }

    try {
        var rows = (Array.isArray(tracks) ? tracks : []).map(function(track, index) {
            return {
                id: session.user.id + ':' + String(track && track.id ? track.id : 'track-' + (index + 1)),
                user_id: session.user.id,
                type: track && track.type === 'local' ? 'local' : 'youtube',
                title: String((track && track.title) || 'Untitled track'),
                source: track && track.type === 'local' ? 'local' : 'youtube',
                payload: _normalizeTrackForAccount(track, index),
                "sortOrder": Number(index),
                "createdAt": (track && track.createdAt) || new Date().toISOString(),
                "updatedAt": new Date().toISOString()
            };
        });

        if (rows.length) {
            var { error } = await client
                .from('user_media')
                .upsert(rows, { onConflict: 'user_id,id' })
                .select('id');

            if (error) {
                throw new Error(
                    (error.message || (isEnglishUi() ? 'Error while syncing tracks.' : 'Erreur lors de la synchronisation des pistes.')) +
                    (error.code ? ' (' + error.code + ')' : '') +
                    (error.hint ? ' : ' + error.hint : '')
                );
            }
        }

        var remoteResponse = await client
            .from('user_media')
            .select('id')
            .eq('user_id', session.user.id);

        if (remoteResponse.error) {
            throw new Error(remoteResponse.error.message || (isEnglishUi() ? 'Error while syncing tracks.' : 'Erreur lors de la synchronisation des pistes.'));
        }

        var localIds = new Set(rows.map(function(row) { return String(row.id); }));
        var deletedIds = (remoteResponse.data || [])
            .map(function(row) { return String(row.id); })
            .filter(function(id) { return !localIds.has(id); });

        if (deletedIds.length) {
            var deleteResponse = await client
                .from('user_media')
                .delete()
                .eq('user_id', session.user.id)
                .in('id', deletedIds);

            if (deleteResponse.error) {
                throw new Error(deleteResponse.error.message || (isEnglishUi() ? 'Error while syncing tracks.' : 'Erreur lors de la synchronisation des pistes.'));
            }
        }

        localStorage.removeItem('note.sync.pending.tracks.' + session.user.id);
        return true;
    } catch (error) {
        localStorage.setItem('note.sync.pending.tracks.' + session.user.id, 'true');
        console.warn(isEnglishUi() ? 'Automatic track sync failed' : 'Synchronisation automatique des pistes échouée', error);
        window.dispatchEvent(new CustomEvent('note:sync-error', {
            detail: { kind: 'tracks', message: error.message || 'Erreur réseau' }
        }));
        if (!silent) {
            window.alert(error.message || (isEnglishUi() ? 'Error while syncing tracks.' : 'Erreur lors de la synchronisation des pistes.'));
        }
        return false;
    }
}

async function syncUserTracksToAccountIfLoggedIn() {
    if (!window.noteSupabase) return;
    var sessionResponse = await window.noteSupabase.auth.getSession();
    var session = sessionResponse && sessionResponse.data ? sessionResponse.data.session : null;
    if (!session || !session.access_token) return;
    return syncUserTracksToAccount({ silent: true });
}

async function restoreUserTracksFromAccount() {
    var client = window.noteSupabase;
    if (!client) return;

    var sessionResponse = await client.auth.getSession();
    var session = sessionResponse && sessionResponse.data ? sessionResponse.data.session : null;
    if (!session || !session.access_token) return;

    try {
        var { data, error } = await client
            .from('user_media')
            .select('*')
            .eq('user_id', session.user.id)
            .order('sortOrder', { ascending: false });

        if (error) {
            throw new Error(error.message || 'Impossible de restaurer les pistes.');
        }

        var rows = Array.isArray(data) ? data : [];

        var restored = rows
            .filter(function(row) { return row && row.payload; })
            .map(function(row) {
                var payload = row.payload || {};
                return {
                    id: String(payload.id || row.id),
                    title: String(payload.title || 'Untitled track'),
                    type: payload.type === 'local' ? 'local' : 'youtube',
                    source: payload.source === 'local' ? 'local' : 'youtube',
                    url: payload.url || null,
                    thumb: payload.thumb || null,
                    createdAt: payload.createdAt || row.createdAt,
                    updatedAt: payload.updatedAt || row.updatedAt
                };
            })
            .filter(function(track) { return track && track.id; });

        // Le compte Supabase est la seule source de vérité : on reflète exactement
        // son contenu, y compris l'absence totale de piste.
        tracks = restored;
        currentTrackIndex = 0;
        _saveTracks();
        await _hydrateLocalTracksFromIndexedDB();
        updateTrackTitle();
    } catch (error) {
        console.warn('Restauration des pistes du compte échouée', error);
    }
}

function clearLocalMediaCache() {
    try {
        if (ytPlayer && ytPlayerReady && typeof ytPlayer.pauseVideo === 'function') {
            ytPlayer.pauseVideo();
        }
    } catch (e) {}

    if (localAudioPlayer) {
        try { localAudioPlayer.pause(); } catch (e) {}
    }

    tracks = [];
    currentTrackIndex = 0;

    try {
        localStorage.removeItem('scribouillart_tracks');
    } catch (e) {}

    _openLocalTracksDB().then(function(db) {
        if (!db) return;
        var tx = db.transaction('tracks', 'readwrite');
        tx.objectStore('tracks').clear();
    }).catch(function() {});

    updateTrackTitle();
    updateMusicUI(false);
}

window.syncUserTracksToAccountIfLoggedIn = syncUserTracksToAccountIfLoggedIn;
window.syncUserTracksToAccount = syncUserTracksToAccount;
window.restoreUserTracksFromAccount = restoreUserTracksFromAccount;
window.clearLocalMediaCache = clearLocalMediaCache;

function readFileAsDataUrl(file) {
    return new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function() { resolve(reader.result); };
        reader.onerror = function() { reject(new Error('Impossible de lire le fichier audio local.')); };
        reader.readAsDataURL(file);
    });
}

function _openLocalTracksDB() {
    return new Promise(function(resolve, reject) {
        if (!('indexedDB' in window)) {
            resolve(null);
            return;
        }

        var request = indexedDB.open('textplaystore_local_tracks', 1);
        request.onupgradeneeded = function() {
            var db = request.result;
            if (!db.objectStoreNames.contains('tracks')) {
                db.createObjectStore('tracks');
            }
        };
        request.onsuccess = function() { resolve(request.result); };
        request.onerror = function() { reject(request.error || new Error('Erreur IndexedDB')); };
    });
}

function _storeLocalTrackData(track) {
    return _openLocalTracksDB().then(function(db) {
        if (!db || !track || track.type !== 'local') return null;
        return new Promise(function(resolve, reject) {
            var tx = db.transaction('tracks', 'readwrite');
            var store = tx.objectStore('tracks');
            store.put(track.url || '', track.id);
            tx.oncomplete = function() { resolve(track); };
            tx.onerror = function() { reject(tx.error || new Error('Impossible de sauvegarder la piste locale.')); };
        });
    });
}

function _getLocalTrackData(track) {
    return _openLocalTracksDB().then(function(db) {
        if (!db || !track || track.type !== 'local') return null;
        return new Promise(function(resolve, reject) {
            var tx = db.transaction('tracks', 'readonly');
            var store = tx.objectStore('tracks');
            var request = store.get(track.id);
            request.onsuccess = function() { resolve(request.result || null); };
            request.onerror = function() { reject(request.error || new Error('Impossible de lire la piste locale.')); };
        });
    }).catch(function() { return null; });
}

function _hydrateLocalTracksFromIndexedDB() {
    if (!Array.isArray(tracks)) return Promise.resolve();

    var localTracks = tracks.filter(function(track) { return track && track.type === 'local' && !track.url; });
    if (!localTracks.length) return Promise.resolve();

    return Promise.all(localTracks.map(function(track) {
        return _getLocalTrackData(track).then(function(dataUrl) {
            if (dataUrl) track.url = dataUrl;
            return track;
        });
    })).then(function() {
        if (typeof updateTrackTitle === 'function') updateTrackTitle();
    });
}

function _extractYouTubeId(url) {
    // Supporte : youtu.be/ID, ?v=ID, /embed/ID, /live/ID, playlists → list=ID
    var patterns = [
        /[?&]v=([^&#]{11})/,
        /youtu\.be\/([^?&#]{11})/,
        /\/embed\/([^?&#]{11})/,
        /\/live\/([^?&#]{11})/,
        /\/shorts\/([^?&#]{11})/
    ];
    for (var i = 0; i < patterns.length; i++) {
        var m = url.match(patterns[i]);
        if (m) return m[1];
    }
    // Si c'est déjà un ID brut de 11 caractères
    if (/^[a-zA-Z0-9_-]{11}$/.test(url.trim())) return url.trim();
    return null;
}

function _showManageTracksModal() {
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999;display:flex;align-items:center;justify-content:center';

    var modal = document.createElement('div');
    modal.style.cssText = 'background:#1e1e1e;border:1px solid #444;border-radius:10px;padding:24px 28px;min-width:340px;max-width:90vw;color:#f1f1f1;font-family:inherit;max-height:80vh;display:flex;flex-direction:column';

    var close = function() { document.body.removeChild(overlay); };

    function render() {
        var titleLabel = isEnglishUi() ? 'Tracks' : 'Pistes';
        var closeLabel = isEnglishUi() ? 'Close' : 'Fermer';
        var playLabel = isEnglishUi() ? 'Play' : 'Lire';
        var deleteLabel = isEnglishUi() ? 'Delete' : 'Supprimer';

        modal.innerHTML = [
            '<p style="margin:0 0 16px;font-size:15px;font-weight:600">' + titleLabel + ' (' + tracks.length + ')</p>',
            '<div id="_trackListContainer" style="overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:6px;margin-bottom:16px">',
            tracks.map(function(t, i) {
                var isCurrent = i === currentTrackIndex;
                return [
                    '<div style="display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:6px;background:' + (isCurrent ? '#2a3f55' : '#2a2a2a') + ';border:1px solid ' + (isCurrent ? '#4a8ec2' : '#444') + '">',
                    '<span style="font-size:11px;color:#888;min-width:16px;text-align:right">' + (i + 1) + '</span>',
                    '<span style="flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + t.title + '">' + t.title + '</span>',
                    '<button data-idx="' + i + '" class="_playTrackBtn" title="' + playLabel + '" style="background:none;border:none;color:#aaa;cursor:pointer;padding:2px 4px;font-size:14px">&#9654;</button>',
                    '<button data-idx="' + i + '" class="_delTrackBtn" title="' + deleteLabel + '" style="background:none;border:none;color:#d63638;cursor:pointer;padding:2px 4px;font-size:15px">&times;</button>',
                    '</div>'
                ].join('');
            }).join(''),
            '</div>',
            '<div style="text-align:right"><button id="_manageClose" style="background:#2a2a2a;border:1px solid #555;border-radius:6px;color:#f1f1f1;cursor:pointer;font-size:13px;padding:6px 16px">' + closeLabel + '</button></div>'
        ].join('');

        modal.querySelector('#_manageClose').addEventListener('click', close);

        modal.querySelectorAll('._delTrackBtn').forEach(function(btn) {
            btn.addEventListener('click', function() {
                var idx = parseInt(btn.dataset.idx);
                tracks.splice(idx, 1);
                _saveTracks();
                syncUserTracksToAccountIfLoggedIn();
                if (tracks.length === 0) {
                    currentTrackIndex = 0;
                    updateTrackTitle();
                    render();
                    return;
                }
                if (currentTrackIndex >= tracks.length) currentTrackIndex = 0;
                updateTrackTitle();
                render();
            });
        });

        modal.querySelectorAll('._playTrackBtn').forEach(function(btn) {
            btn.addEventListener('click', function() {
                var idx = parseInt(btn.dataset.idx);
                currentTrackIndex = idx;
                updateTrackTitle();
                if (ytPlayer && ytPlayerReady) {
                    ytPlayer.loadVideoById({ videoId: tracks[idx].id, startSeconds: 0 });
                    ytPlayer.playVideo();
                    updateMusicUI(true);
                }
                render();
            });
        });
    }

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });
    render();
}

function _showAddTrackModal() {
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999;display:flex;align-items:center;justify-content:center';

    var modal = document.createElement('div');
    modal.style.cssText = 'background:#1e1e1e;border:1px solid #444;border-radius:10px;padding:24px 28px;min-width:320px;color:#f1f1f1;font-family:inherit';
    var addTrackTitle = isEnglishUi() ? 'Add a track' : 'Ajouter une piste';
    var youtubeLabel = isEnglishUi() ? 'YouTube link (video, live, radio…) or ID' : 'Lien YouTube (vidéo, live, radio…) ou ID';
    var displayedTitleLabel = isEnglishUi() ? 'Displayed title' : 'Titre affiché';
    var cancelLabel = isEnglishUi() ? 'Cancel' : 'Annuler';
    var addLabel = isEnglishUi() ? 'Add' : 'Ajouter';

    modal.innerHTML = [
        '<p style="margin:0 0 16px;font-size:15px;font-weight:600">' + addTrackTitle + '</p>',
        '<label style="font-size:12px;color:#aaa;display:block;margin-bottom:4px">' + youtubeLabel + '</label>',
        '<input id="_addUrl" type="text" placeholder="https://www.youtube.com/watch?v=..." style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid #555;background:#2a2a2a;color:#f1f1f1;font-size:13px;box-sizing:border-box;margin-bottom:12px">',
        '<label style="font-size:12px;color:#aaa;display:block;margin-bottom:4px">' + displayedTitleLabel + '</label>',
        '<input id="_addTitle" type="text" placeholder="My radio, my playlist…" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid #555;background:#2a2a2a;color:#f1f1f1;font-size:13px;box-sizing:border-box;margin-bottom:18px">',
        '<div style="display:flex;gap:10px;justify-content:flex-end">',
        '<button id="_addCancel" style="background:none;border:none;color:#888;cursor:pointer;font-size:13px;padding:6px 12px">' + cancelLabel + '</button>',
        '<button id="_addConfirm" style="background:#4a8ec2;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:13px;padding:6px 16px">' + addLabel + '</button>',
        '</div>'
    ].join('');

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var urlInput   = modal.querySelector('#_addUrl');
    var titleInput = modal.querySelector('#_addTitle');
    var close = function() { document.body.removeChild(overlay); };

    setTimeout(function() { urlInput.focus(); }, 50);

    modal.querySelector('#_addCancel').addEventListener('click', close);
    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });

    modal.querySelector('#_addConfirm').addEventListener('click', async function() {
        var url   = urlInput.value.trim();
        var title = titleInput.value.trim() || url;
        var id    = _extractYouTubeId(url);

        if (!id) {
            urlInput.style.borderColor = '#d63638';
            urlInput.placeholder = isEnglishUi() ? 'YouTube link not recognized…' : 'Lien YouTube non reconnu…';
            return;
        }

        tracks.push({ id: id, title: title });
        _saveTracks();
        var synced = await syncUserTracksToAccountIfLoggedIn();
        if (synced === false) {
            tracks.pop();
            _saveTracks();
            urlInput.style.borderColor = '#d63638';
            urlInput.focus();
            return;
        }
        close();

        // Aller directement sur la piste ajoutée
        currentTrackIndex = tracks.length - 1;
        updateTrackTitle();
        if (ytPlayer && ytPlayerReady) {
            ytPlayer.loadVideoById({ videoId: id, startSeconds: 0 });
            ytPlayer.playVideo();
            updateMusicUI(true);
        }
    });
}

function formatTrackTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '00:00';
    var totalSeconds = Math.floor(seconds);
    var minutes = Math.floor(totalSeconds / 60);
    var secs = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
}

function updateLocalProgress() {
    var audio = ensureLocalAudioPlayer();
    var currentTimeEl = document.querySelector('.music-current-time');
    var progressEl = document.querySelector('.music-progress-bar span');
    var duration = audio && audio.duration && isFinite(audio.duration) ? audio.duration : 0;
    var current = audio && audio.currentTime && isFinite(audio.currentTime) ? audio.currentTime : 0;

    if (currentTimeEl) {
        currentTimeEl.textContent = formatTrackTime(current);
    }

    if (progressEl) {
        if (!duration) {
            progressEl.style.width = '0%';
        } else {
            progressEl.style.width = ((current / duration) * 100).toFixed(2) + '%';
        }
    }
}

function updateYouTubeProgress() {
    if (!ytPlayer || !ytPlayerReady || !ytPlayer.getCurrentTime || !ytPlayer.getDuration) return;

    var currentTimeEl = document.querySelector('.music-current-time');
    var progressEl = document.querySelector('.music-progress-bar span');
    var current = ytPlayer.getCurrentTime();
    var duration = ytPlayer.getDuration();

    if (currentTimeEl) {
        currentTimeEl.textContent = formatTrackTime(current);
    }

    if (progressEl) {
        if (!duration) {
            progressEl.style.width = '0%';
        } else {
            progressEl.style.width = ((current / duration) * 100).toFixed(2) + '%';
        }
    }
}

function startYouTubeProgressLoop() {
    if (youtubeProgressTimer) {
        clearInterval(youtubeProgressTimer);
    }
    youtubeProgressTimer = setInterval(function() {
        if (!ytPlayer || !ytPlayerReady) return;
        var state = ytPlayer.getPlayerState();
        if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) {
            updateYouTubeProgress();
        }
    }, 500);
}

function seekToProgressRatio(ratio) {
    var track = tracks[currentTrackIndex];
    if (!track) return;

    if (isLocalTrack(track)) {
        var audio = ensureLocalAudioPlayer();
        if (!audio.duration || !isFinite(audio.duration)) return;
        audio.currentTime = Math.min(Math.max((ratio * audio.duration), 0), audio.duration);
        updateLocalProgress();
        return;
    }

    if (!ytPlayer || !ytPlayerReady || !ytPlayer.seekTo) return;
    var duration = ytPlayer.getDuration ? ytPlayer.getDuration() : 0;
    if (!duration) return;
    ytPlayer.seekTo(Math.min(Math.max(ratio * duration, 0), duration), true);
    updateYouTubeProgress();
}

function seekProgressBar(event) {
    var progressBar = document.querySelector('.music-progress-bar');
    if (!progressBar) return;

    var rect = progressBar.getBoundingClientRect();
    var ratio = (event.clientX - rect.left) / rect.width;
    ratio = Math.min(Math.max(ratio, 0), 1);
    seekToProgressRatio(ratio);
}

function ensureLocalAudioPlayer() {
    if (localAudioPlayer) return localAudioPlayer;
    localAudioPlayer = document.getElementById('localAudioPlayer');
    if (!localAudioPlayer) {
        localAudioPlayer = document.createElement('audio');
        localAudioPlayer.id = 'localAudioPlayer';
        localAudioPlayer.preload = 'metadata';
        localAudioPlayer.style.display = 'none';
        document.body.appendChild(localAudioPlayer);
    }

    localAudioPlayer.onplay = function() { updateMusicUI(true); updateLocalProgress(); };
    localAudioPlayer.onpause = function() { updateMusicUI(false); updateLocalProgress(); };
    localAudioPlayer.onended = function() {
        if (!tracks.length) return;
        changeTrack(1);
    };
    localAudioPlayer.ontimeupdate = updateLocalProgress;
    localAudioPlayer.onloadedmetadata = updateLocalProgress;

    return localAudioPlayer;
}

function isLocalTrack(track) {
    return !!(track && track.type === 'local');
}

function updateMusicUI(playing) {
    var iconPlay  = document.querySelector('.sc-icon-play');
    var iconPause = document.querySelector('.sc-icon-pause');
    var bars      = document.getElementById('scBars');
    if (iconPlay && iconPause) {
        iconPlay.style.display  = playing ? 'none'  : 'block';
        iconPause.style.display = playing ? 'block' : 'none';
    }
    if (bars) bars.classList.toggle('playing', playing);
}

function updateTrackTitle() {
    var track = tracks[currentTrackIndex] || null;
    var scPlayer = document.getElementById('scPlayer');
    var titleEl = document.querySelector('.sc-title');
    var thumb = document.getElementById('scThumb');
    var thumbLink = document.getElementById('scThumbLink');
    var currentTimeEl = document.querySelector('.music-current-time');
    var totalTimeEl = document.querySelector('.music-total-time');
    var progressEl = document.querySelector('.music-progress-bar span');

    if (scPlayer) {
        scPlayer.classList.toggle('music-empty', !track);
    }

    if (!track) {
        if (titleEl) {
            titleEl.textContent = '';
            titleEl.title = '';
        }
        if (thumb) {
            thumb.removeAttribute('src');
            thumb.alt = '';
        }
        if (thumbLink) {
            thumbLink.style.display = 'none';
            thumbLink.href = '#';
            thumbLink.title = '';
        }
        if (currentTimeEl) currentTimeEl.textContent = '00:00';
        if (totalTimeEl) totalTimeEl.textContent = '00:00';
        if (progressEl) progressEl.style.width = '0%';
        return;
    }

    if (titleEl) {
        titleEl.textContent = track.title;
        titleEl.title = track.title;
    }

    if (thumb) {
        thumb.alt = track.title;
        thumb.style.background = 'rgba(255,255,255,0.06)';
        thumb.style.padding = '0';
        thumb.style.boxSizing = 'border-box';
        thumb.style.opacity = '0';
        thumb.style.transition = 'opacity 0.12s ease';

        if (isLocalTrack(track)) {
            thumb.onload = function() {
                thumb.style.opacity = '1';
            };
            thumb.onerror = function() {
                thumb.style.opacity = '1';
            };
            thumb.src = 'assets/icons/logonote.png';
            thumb.style.objectFit = 'contain';
            thumb.style.background = '#d7d0c5';
            thumb.style.padding = '18%';
            thumb.style.opacity = '1';
        } else {
            thumb.style.objectFit = 'cover';
            var candidates = ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg', 'default.jpg'];
            var currentIndex = 0;

            function setFallbackThumb() {
                thumb.onload = function() {
                    thumb.style.opacity = '1';
                };
                thumb.onerror = function() {
                    thumb.style.opacity = '1';
                };
                thumb.src = 'assets/icons/logonote.png';
                thumb.style.objectFit = 'contain';
                thumb.style.background = '#d7d0c5';
                thumb.style.padding = '18%';
                thumb.style.opacity = '1';
            }

            function setThumbCandidate() {
                if (currentIndex >= candidates.length) {
                    setFallbackThumb();
                    return;
                }
                thumb.onload = function() {
                    thumb.style.opacity = '1';
                };
                thumb.onerror = function() {
                    setThumbCandidate();
                };
                thumb.src = 'https://img.youtube.com/vi/' + track.id + '/' + candidates[currentIndex];
                currentIndex += 1;
            }

            setThumbCandidate();
        }
    }

    if (thumbLink) {
        if (isLocalTrack(track)) {
            thumbLink.href = '#';
            thumbLink.title = '';
            thumbLink.style.display = '';
            thumbLink.style.pointerEvents = 'none';
        } else {
            thumbLink.href = 'https://www.youtube.com/watch?v=' + track.id;
            thumbLink.title = 'Ouvrir sur YouTube';
            thumbLink.style.display = '';
            thumbLink.style.pointerEvents = '';
        }
    }

    if (currentTimeEl) currentTimeEl.textContent = '00:00';
    if (totalTimeEl) totalTimeEl.textContent = '00:00';
    if (progressEl) progressEl.style.width = '0%';
}

// Appelée automatiquement par l'API YouTube quand elle est prête
function openLocalMusicPicker() {
    var input = document.getElementById('localMusicInput');
    if (!input) return;
    input.value = '';
    input.click();
}

async function handleLocalAudioSelection(event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;

    try {
        var dataUrl = await readFileAsDataUrl(file);
        var localTrack = {
            id: 'local-' + Date.now(),
            title: file.name.replace(/\.[^/.]+$/, '') || 'Musique locale',
            type: 'local',
            url: dataUrl
        };

        tracks.push(localTrack);
        await _storeLocalTrackData(localTrack);
        _saveTracks();
        syncUserTracksToAccountIfLoggedIn();

        currentTrackIndex = tracks.length - 1;
        updateTrackTitle();

        var audio = ensureLocalAudioPlayer();
        audio.src = dataUrl;
        audio.play().catch(function() {});
        updateMusicUI(true);
    } catch (e) {
        console.error(e);
    } finally {
        event.target.value = '';
    }
}

function onYouTubeIframeAPIReady() {
    var initialTrack = tracks[currentTrackIndex] || null;
    ytPlayer = new YT.Player('ytApiContainer', {
        height: '1',
        width: '1',
        videoId: initialTrack && !isLocalTrack(initialTrack) ? initialTrack.id : '',
        playerVars: { autoplay: 0, controls: 0, playsinline: 1 },
        events: {
            onReady: function (e) {
                ytPlayerReady = true;
                var vol = document.getElementById('scVolume');
                if (vol) e.target.setVolume(parseInt(vol.value, 10) || 80);
                updateYouTubeProgress();
            },
            onStateChange: function (e) {
                var playing = (e.data === YT.PlayerState.PLAYING);
                updateMusicUI(playing);
                updateYouTubeProgress();

                if (playing || e.data === YT.PlayerState.BUFFERING) {
                    startYouTubeProgressLoop();
                } else if (youtubeProgressTimer) {
                    clearInterval(youtubeProgressTimer);
                    youtubeProgressTimer = null;
                }
            }
        }
    });
}

function playCurrentTrack() {
    if (!tracks.length) return;

    var track = tracks[currentTrackIndex];
    if (isLocalTrack(track)) {
        var audio = ensureLocalAudioPlayer();
        if (!audio.src || audio.src !== track.url) {
            audio.src = track.url;
            audio.load();
        }

        if (audio.paused) {
            audio.play().then(function() {
                updateMusicUI(true);
            }).catch(function() {
                audio.load();
                audio.play().catch(function() {});
                updateMusicUI(true);
            });
        } else {
            audio.pause();
            updateMusicUI(false);
        }
        return;
    }

    if (!ytPlayer || !ytPlayerReady) {
        return;
    }

    var state = ytPlayer.getPlayerState();
    if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) {
        ytPlayer.pauseVideo();
        updateMusicUI(false);
    } else {
        if (state === YT.PlayerState.UNSTARTED || state === -1 || state === YT.PlayerState.ENDED) {
            ytPlayer.loadVideoById({ videoId: track.id, startSeconds: 0 });
        }
        ytPlayer.playVideo();
        updateMusicUI(true);
    }
}

function changeTrack(direction) {
    if (!tracks.length) return;

    var previousTrack = tracks[currentTrackIndex];
    var previousLocalAudio = ensureLocalAudioPlayer();
    if (previousTrack && isLocalTrack(previousTrack) && previousLocalAudio && previousLocalAudio.src) {
        previousLocalAudio.pause();
        previousLocalAudio.currentTime = 0;
    }
    if (ytPlayer && ytPlayerReady && (!previousTrack || !isLocalTrack(previousTrack))) {
        try {
            ytPlayer.stopVideo();
        } catch (e) {}
    }

    currentTrackIndex = (currentTrackIndex + direction + tracks.length) % tracks.length;
    updateTrackTitle();

    var track = tracks[currentTrackIndex];
    if (isLocalTrack(track)) {
        var audio = ensureLocalAudioPlayer();
        if (track.url) {
            audio.src = track.url;
            audio.currentTime = 0;
            audio.pause();
        }
        updateMusicUI(false);
        return;
    }

    if (!ytPlayerReady || !ytPlayer) return;
    ytPlayer.loadVideoById({ videoId: track.id, startSeconds: 0 });
    ytPlayer.pauseVideo();
    updateMusicUI(false);
}

(function initCustomMusicControls() {
    var playBtn     = document.getElementById('scPlayBtn');
    var prevBtn     = document.getElementById('scPrevBtn');
    var nextBtn     = document.getElementById('scNextBtn');
    var volumeInput = document.getElementById('scVolume');
    var addBtn      = document.getElementById('youtubeAddBtn');
    var localBtn    = document.getElementById('localMusicBtn');
    var localInput  = document.getElementById('localMusicInput');
    var manageBtn   = document.getElementById('youtubeManageBtn');

    if (!playBtn) return;

    var progressBar = document.querySelector('.music-progress-bar');

    if (addBtn) addBtn.addEventListener('click', _showAddTrackModal);
    if (localBtn) localBtn.addEventListener('click', openLocalMusicPicker);
    if (localInput) localInput.addEventListener('change', handleLocalAudioSelection);
    if (manageBtn) manageBtn.addEventListener('click', _showManageTracksModal);
    if (progressBar) progressBar.addEventListener('click', seekProgressBar);

    _hydrateLocalTracksFromIndexedDB().then(function() {
        updateTrackTitle();
    });

    playBtn.addEventListener('click', playCurrentTrack);

    if (volumeInput) {
        volumeInput.addEventListener('input', function () {
            var audio = ensureLocalAudioPlayer();
            if (tracks[currentTrackIndex] && isLocalTrack(tracks[currentTrackIndex])) {
                audio.volume = parseInt(this.value, 10) / 100;
                return;
            }
            if (ytPlayer && ytPlayerReady) {
                ytPlayer.setVolume(parseInt(this.value, 10) || 0);
            }
        });
    }

    if (prevBtn) prevBtn.addEventListener('click', function () { changeTrack(-1); });
    if (nextBtn) nextBtn.addEventListener('click', function () { changeTrack(1);  });
})();
