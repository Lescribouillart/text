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
// Les pistes ne sont jamais conservées dans le navigateur : elles vivent dans le compte
// Supabase (table user_media) et sont chargées en mémoire à la connexion.
var tracks = [];

function isEnglishUi() {
    try {
        var settings = JSON.parse(localStorage.getItem('textplaystore_settings') || '{}');
        return settings.language === 'en' || document.documentElement.lang === 'en';
    } catch (error) {
        return document.documentElement.lang === 'en';
    }
}

function _trackErrorMessage(error) {
    if (!error) return 'Erreur inconnue.';
    var parts = [error.message || String(error)];
    if (error.code) parts.push('code ' + error.code);
    if (error.hint) parts.push(error.hint);
    return parts.join(' – ');
}

function _isCloudTrack(track) {
    return !!track && track.type !== 'local';
}

async function _getTrackAccount() {
    var client = window.noteSupabase;
    if (!client) {
        throw new Error('Le service de compte (Supabase) n’est pas disponible.');
    }

    var response = await client.auth.getSession();
    var session = response && response.data ? response.data.session : null;
    if (!session) {
        throw new Error('Vous devez être connecté pour enregistrer vos pistes.');
    }

    return { client: client, userId: session.user.id };
}

function _trackToRow(track, position, userId) {
    var title = String(track.title || 'Untitled track');
    var now = new Date().toISOString();
    return {
        id: String(track.rowId || track.id),
        user_id: userId,
        type: 'youtube',
        title: title,
        source: 'youtube',
        payload: { id: String(track.id), title: title, type: 'youtube', source: 'youtube' },
        sortOrder: Number(position),
        createdAt: track.createdAt || now,
        updatedAt: now
    };
}

// Enregistre UNE piste dans le compte et attend la confirmation du serveur.
async function saveTrackToAccount(track, position) {
    var account = await _getTrackAccount();
    var row = _trackToRow(track, position, account.userId);

    var result = await account.client
        .from('user_media')
        .upsert(row, { onConflict: 'user_id,id' })
        .select();

    if (result.error) throw result.error;
    if (!result.data || !result.data.length) {
        throw new Error('Le serveur n’a pas confirmé l’enregistrement.');
    }

    track.rowId = row.id;
    track.createdAt = row.createdAt;
    return result.data[0];
}

// Supprime UNE piste du compte (jamais de suppression « en masse »).
async function removeTrackFromAccount(track) {
    var account = await _getTrackAccount();

    var result = await account.client
        .from('user_media')
        .delete()
        .eq('user_id', account.userId)
        .eq('id', String(track.rowId || track.id));

    if (result.error) throw result.error;
}

function _cueCurrentTrack() {
    var track = tracks[currentTrackIndex];
    if (ytPlayer && ytPlayerReady && track && !isLocalTrack(track)) {
        try {
            ytPlayer.cueVideoById({ videoId: track.id, startSeconds: 0 });
        } catch (e) {}
    }
}

// Anciennes pistes enregistrées dans le navigateur par les versions précédentes :
// envoyées une seule fois vers le compte, puis supprimées du navigateur.
async function _importLegacyTracks() {
    var raw = null;
    try {
        raw = localStorage.getItem('scribouillart_tracks');
    } catch (e) {
        return;
    }
    if (!raw) return;

    var legacy = [];
    try {
        legacy = JSON.parse(raw);
    } catch (e) {
        legacy = [];
    }
    if (!Array.isArray(legacy)) legacy = [];

    var candidates = legacy.filter(function(track) {
        if (!track || !track.id || track.type === 'local') return false;
        return !tracks.some(function(known) { return known.id === String(track.id); });
    });

    var onlyDefaults = candidates.length === _legacyDefaultTracks.length && candidates.every(function(track, index) {
        return String(track.id) === _legacyDefaultTracks[index];
    });

    if (!onlyDefaults) {
        for (var i = 0; i < candidates.length; i++) {
            var imported = {
                id: String(candidates[i].id),
                title: String(candidates[i].title || candidates[i].id),
                type: 'youtube'
            };
            await saveTrackToAccount(imported, tracks.length);
            tracks.push(imported);
        }
    }

    try {
        localStorage.removeItem('scribouillart_tracks');
    } catch (e) {}
}

// Charge les pistes du compte en mémoire (appelé à la connexion).
async function loadTracksFromAccount() {
    var account = await _getTrackAccount();

    var result = await account.client
        .from('user_media')
        .select('*')
        .eq('user_id', account.userId)
        .neq('type', 'avatar')
        .order('sortOrder', { ascending: true });

    if (result.error) throw result.error;

    tracks = (result.data || [])
        .filter(function(row) { return row.type !== 'avatar'; })
        .map(function(row) {
            var payload = row.payload || {};
            return {
                id: String(payload.id || row.id),
                rowId: String(row.id),
                title: String(payload.title || row.title || 'Untitled track'),
                type: 'youtube',
                createdAt: row.createdAt
            };
        })
        .filter(function(track) { return track.id; });
    currentTrackIndex = 0;

    try {
        await _importLegacyTracks();
    } catch (error) {
        console.warn('Import des anciennes pistes reporté', error);
    }

    updateTrackTitle();
    _cueCurrentTrack();
    return tracks;
}

function clearLocalMediaCache() {
    try {
        if (ytPlayer && ytPlayerReady && typeof ytPlayer.stopVideo === 'function') {
            ytPlayer.stopVideo();
        }
    } catch (e) {}

    if (localAudioPlayer) {
        try {
            localAudioPlayer.pause();
            localAudioPlayer.removeAttribute('src');
            localAudioPlayer.load();
        } catch (e) {}
    }

    tracks = [];
    currentTrackIndex = 0;
    updateTrackTitle();
    updateMusicUI(false);
}

window.loadTracksFromAccount = loadTracksFromAccount;
window.clearLocalMediaCache = clearLocalMediaCache;

function readFileAsDataUrl(file) {
    return new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function() { resolve(reader.result); };
        reader.onerror = function() { reject(new Error('Impossible de lire le fichier audio local.')); };
        reader.readAsDataURL(file);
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
            btn.addEventListener('click', async function() {
                var idx = parseInt(btn.dataset.idx);
                var track = tracks[idx];
                if (!track) return;

                if (_isCloudTrack(track)) {
                    try {
                        await removeTrackFromAccount(track);
                    } catch (error) {
                        window.alert((isEnglishUi() ? 'The track could not be deleted from your account.' : 'La piste n’a pas pu être supprimée de votre compte.') + '\n\n' + _trackErrorMessage(error));
                        return;
                    }
                }

                tracks.splice(idx, 1);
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
        '<p id="_addError" style="display:none;margin:-8px 0 14px;font-size:12px;line-height:1.4;color:#ff8a8a;max-width:320px"></p>',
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

        var existingIndex = -1;
        for (var i = 0; i < tracks.length; i++) {
            if (tracks[i] && tracks[i].id === id) { existingIndex = i; break; }
        }

        // Piste déjà présente : on la sélectionne sans créer de doublon.
        if (existingIndex !== -1) {
            close();
            currentTrackIndex = existingIndex;
            updateTrackTitle();
            if (ytPlayer && ytPlayerReady) {
                ytPlayer.loadVideoById({ videoId: id, startSeconds: 0 });
                ytPlayer.playVideo();
                updateMusicUI(true);
            }
            return;
        }

        var track = { id: id, title: title, type: 'youtube' };
        var confirmButton = this;
        var errorBox = modal.querySelector('#_addError');
        confirmButton.disabled = true;
        errorBox.style.display = 'none';

        try {
            await saveTrackToAccount(track, tracks.length);
        } catch (error) {
            confirmButton.disabled = false;
            errorBox.textContent = (isEnglishUi() ? 'The track could not be saved to your account: ' : 'La piste n’a pas pu être enregistrée sur votre compte : ') + _trackErrorMessage(error);
            errorBox.style.display = 'block';
            return;
        }

        tracks.push(track);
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

        // Fichier audio local : lecture pour la session en cours uniquement.
        // Il n'est ni conservé dans le navigateur ni envoyé au compte.
        tracks.push(localTrack);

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

    updateTrackTitle();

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
