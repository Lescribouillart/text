
// ─── Stockage des cartes : Supabase uniquement ─────────────────────────────
// Le contenu de l'utilisateur n'est jamais conservé dans le navigateur
// (ni IndexedDB, ni localStorage). Chaque écriture part vers le compte Supabase
// et n'est affichée qu'une fois confirmée par le serveur. Les cartes chargées
// restent seulement en mémoire pour la session en cours.

// Backend sécurisé (service role) requis pour les opérations admin comme la suppression de compte.
const BACKEND_API_BASE_URL = 'https://note-backend-ateu.onrender.com';

const _LEGACY_DB_NAME = 'scribouillart_db';
const _LEGACY_DB_STORE = 'articles';
let _cloudUserId = null;
let _cardsCache = [];

function _cloudClient() {
    return window.noteSupabase || null;
}

function _setCloudUser(userId) {
    const nextUserId = userId || null;
    if (_cloudUserId !== nextUserId) {
        _cardsCache = [];
    }
    _cloudUserId = nextUserId;
}

function _assertCloudReady() {
    const client = _cloudClient();
    if (!client) {
        throw new Error('Le service de compte (Supabase) n’est pas disponible.');
    }
    if (!_cloudUserId) {
        throw new Error('Vous devez être connecté pour enregistrer vos données.');
    }
    return client;
}

function _cloudErrorMessage(error) {
    if (!error) return 'Erreur inconnue.';
    const parts = [error.message || String(error)];
    if (error.code) parts.push(`code ${error.code}`);
    if (error.hint) parts.push(error.hint);
    if (/failed to fetch/i.test(String(error.message || error))) {
        parts.push('connexion au serveur impossible (réseau, bloqueur de contenu ou jeton de connexion trop volumineux)');
    }
    return parts.join(' – ');
}

function _reportCloudError(prefix, error) {
    console.error(prefix, error);
    window.alert(`${prefix}\n\n${_cloudErrorMessage(error)}`);
}

function _rowToArticle(row) {
    const stamp = row.updatedAt || row.createdAt || '';
    const parsed = stamp ? new Date(stamp) : null;
    return {
        id: Number(row.id),
        subject: String(row.subject || ''),
        preview: String(row.preview || ''),
        content: String(row.content || ''),
        color: String(row.color || ''),
        sortOrder: Number(row.sortOrder ?? 0),
        createdAt: row.createdAt || '',
        updatedAt: row.updatedAt || '',
        date: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toLocaleString('fr-FR') : ''
    };
}

function _articleToRow(article, now) {
    const known = _cardsCache.find(card => card.id === Number(article.id));
    return {
        id: Number(article.id),
        user_id: _cloudUserId,
        subject: String(article.subject || ''),
        preview: String(article.preview || ''),
        content: String(article.content || ''),
        color: String(article.color || ''),
        sortOrder: Number(article.sortOrder ?? 0),
        createdAt: known?.createdAt || article.createdAt || now,
        updatedAt: now
    };
}

function _sortArticlesForDisplay(articles) {
    return [...articles].sort((a, b) => {
        const leftOrder = Number.isFinite(a.sortOrder) ? a.sortOrder : null;
        const rightOrder = Number.isFinite(b.sortOrder) ? b.sortOrder : null;

        if (leftOrder === null && rightOrder === null) {
            return b.id - a.id;
        }
        if (leftOrder === null) {
            return 1;
        }
        if (rightOrder === null) {
            return -1;
        }
        if (rightOrder !== leftOrder) {
            return rightOrder - leftOrder;
        }
        return b.id - a.id;
    });
}

async function _cardsReload() {
    const client = _cloudClient();
    const userId = _cloudUserId;
    if (!client || !userId) {
        _cardsCache = [];
        return _cardsCache;
    }

    const { data, error } = await client
        .from('user_cards')
        .select('*')
        .eq('user_id', userId);

    if (error) throw error;
    if (userId !== _cloudUserId) return _cardsCache;

    _cardsCache = (data || []).map(_rowToArticle);
    return _cardsCache;
}

async function _dbGetAll() {
    return _sortArticlesForDisplay(_cardsCache).map(card => ({ ...card }));
}

async function _dbPutMany(articles) {
    const client = _assertCloudReady();
    if (!articles.length) return [];

    const now = new Date().toISOString();
    const rows = articles.map(article => _articleToRow(article, now));

    const { data, error } = await client
        .from('user_cards')
        .upsert(rows, { onConflict: 'user_id,id' })
        .select();

    if (error) throw error;
    if (!data || data.length !== rows.length) {
        throw new Error('Le serveur n’a pas confirmé l’enregistrement.');
    }

    const saved = data.map(_rowToArticle);
    saved.forEach((card) => {
        const index = _cardsCache.findIndex(existing => existing.id === card.id);
        if (index === -1) {
            _cardsCache.push(card);
        } else {
            _cardsCache[index] = card;
        }
    });
    return saved;
}

async function _dbPut(article) {
    const [saved] = await _dbPutMany([article]);
    return saved;
}

async function _dbDelete(id) {
    const client = _assertCloudReady();
    const cardId = Number(id);

    const { error } = await client
        .from('user_cards')
        .delete()
        .eq('user_id', _cloudUserId)
        .eq('id', cardId);

    if (error) throw error;
    _cardsCache = _cardsCache.filter(card => card.id !== cardId);
}

// ─── Anciennes données locales (versions précédentes de l'application) ──────
// Si un navigateur contient encore des cartes créées avant le passage au compte,
// elles sont envoyées une seule fois vers le compte connecté, puis supprimées
// du navigateur. Rien n'est supprimé tant que l'envoi n'a pas réussi, et cette
// opération ne doit JAMAIS bloquer l'application (une base verrouillée par un
// autre onglet ne répond pas) : tout est borné dans le temps.

function _withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fallback), ms);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            () => { clearTimeout(timer); resolve(fallback); }
        );
    });
}

// Retourne la liste des anciennes cartes, ou null si elles n'ont pas pu être lues.
function _legacyReadCards() {
    const read = new Promise(async (resolve, reject) => {
        const cards = [];

        try {
            const raw = localStorage.getItem('scribouillart_articles');
            const parsed = raw ? JSON.parse(raw) : [];
            if (Array.isArray(parsed)) cards.push(...parsed);
        } catch (error) {
            console.warn('Anciennes cartes localStorage illisibles', error);
        }

        if (!('indexedDB' in window)) {
            resolve(cards);
            return;
        }

        try {
            if (indexedDB.databases) {
                const databases = await indexedDB.databases();
                if (!databases.some(database => database.name === _LEGACY_DB_NAME)) {
                    resolve(cards);
                    return;
                }
            }

            const request = indexedDB.open(_LEGACY_DB_NAME);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(_LEGACY_DB_STORE)) {
                    db.close();
                    resolve(cards);
                    return;
                }
                const getAll = db.transaction(_LEGACY_DB_STORE, 'readonly').objectStore(_LEGACY_DB_STORE).getAll();
                getAll.onsuccess = () => {
                    db.close();
                    resolve(cards.concat(getAll.result || []));
                };
                getAll.onerror = () => {
                    db.close();
                    reject(getAll.error);
                };
            };
        } catch (error) {
            reject(error);
        }
    });

    return _withTimeout(read, 4000, null);
}

function _legacyDeleteDatabase(name) {
    return _withTimeout(new Promise((resolve) => {
        if (!('indexedDB' in window)) {
            resolve();
            return;
        }
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
    }), 3000);
}

async function _importLegacyCards() {
    const legacyCards = await _legacyReadCards();
    if (legacyCards === null) {
        // Lecture impossible pour l'instant : on ne supprime rien, nouvel essai à la prochaine connexion.
        return;
    }

    const knownIds = new Set(_cardsCache.map(card => card.id));
    const missing = legacyCards
        .filter(card => card && Number.isFinite(Number(card.id)) && !knownIds.has(Number(card.id)))
        .map((card) => {
            const created = new Date(Number(card.id));
            return {
                ...card,
                id: Number(card.id),
                createdAt: Number.isNaN(created.getTime()) ? undefined : created.toISOString()
            };
        });

    if (missing.length) {
        await _dbPutMany(missing);
    }

    try {
        localStorage.removeItem('scribouillart_articles');
        localStorage.removeItem('scribouillart_editor_content');
        localStorage.removeItem('scribouillart_editor_subject');
        localStorage.removeItem('scribouillart_editor_timestamp');
    } catch (error) {
        console.warn('Nettoyage des anciennes données locales impossible', error);
    }
    await _legacyDeleteDatabase(_LEGACY_DB_NAME);
    await _legacyDeleteDatabase('textplaystore_local_tracks');
}

// Initialiser l'éditeur
initEditor();

async function initEditor() {
    const editor = document.getElementById('editor');
    const articleSubject = document.getElementById('articleSubject');
    const linkBtn = document.getElementById('linkBtn');
    const unlinkBtn = document.getElementById('unlinkBtn');
    const imageBtn = document.getElementById('imageBtn');
    const sourceBtn = document.getElementById('sourceBtn');
    const organizeToolbarBtn = document.getElementById('organizeToolbarBtn');
    const toolbarSaveBtn = document.getElementById('toolbarSaveBtn');
    const toolbarEditorBtn = document.getElementById('toolbarEditorBtn');
    const saveAsBtn = document.getElementById('saveAsBtn');
    const addBtn = document.getElementById('addBtn');
    const loadBtn = document.getElementById('loadBtn');
    const articlesList = document.getElementById('articlesList');
    const bottomTabs = document.querySelectorAll('.bottom-tab');
    const formatSelect = document.getElementById('formatSelect');
    const globalSearchInput = document.getElementById('globalSearchInput');
    const searchResultsList = document.getElementById('searchResultsList');
    const cardsScreenList = document.getElementById('cardsScreenList');
    const textColor = document.getElementById('textColor');
    const bgColor = document.getElementById('bgColor');
    const themeToggleBtn = document.getElementById('themeToggleBtn');
    const dyslexiaToggleBtn = document.getElementById('dyslexiaToggleBtn');
    const youtubeToggle = document.getElementById('youtubeToggle');

    const settingsState = {
        spellcheck: true,
        lineNumbers: false,
        wrap: true,
        autoSave: true,
        defaultFormat: '.txt',
        theme: 'dark',
        language: 'fr',
        dyslexia: localStorage.getItem('textplaystore_dyslexia_mode') === 'true',
        fontSize: '14px',
        fontFamily: 'System Sans-Serif',
        updateLabels: {
            theme: 'Sombre',
            fontSize: 'Moyenne (14px)',
            fontFamily: 'System Sans-Serif',
            defaultFormat: '.txt'
        }
    };

    let translations = { fr: {}, en: {} };

    let currentArticleId = null;
    let isSourceMode = false;
    let hasUnsavedChanges = false;
    let draggedArticleId = null;
    let isAddButtonLocked = false;
    let savedEditorSelection = null;

    if (articlesList) {
        await refreshArticlesList();
    }

    function getToolbarOrder() {
        const toolbar = document.querySelector('.editor-toolbar');
        if (!toolbar) return [];

        return Array.from(toolbar.querySelectorAll('.toolbar-btn:not(#organizeToolbarBtn):not(#toolbarSaveBtn):not(#toolbarEditorBtn)'))
            .map(btn => btn.id || btn.dataset.command)
            .filter(Boolean);
    }

    function saveToolbarOrder() {
        localStorage.setItem('textToolbarOrder', JSON.stringify(getToolbarOrder()));
    }

    function applySavedToolbarOrder() {
        const toolbar = document.querySelector('.editor-toolbar');
        if (!toolbar) return;

        const savedOrder = JSON.parse(localStorage.getItem('textToolbarOrder') || '[]');
        if (!Array.isArray(savedOrder) || savedOrder.length === 0) return;

        const draggableButtons = Array.from(toolbar.querySelectorAll('.toolbar-btn:not(#organizeToolbarBtn):not(#toolbarSaveBtn):not(#toolbarEditorBtn)'));
        const keyMap = new Map(draggableButtons.map(btn => [(btn.id || btn.dataset.command), btn]));

        const orderedButtons = [];
        savedOrder.forEach(key => {
            const btn = keyMap.get(key);
            if (btn) {
                orderedButtons.push(btn);
            }
        });

        draggableButtons.forEach(btn => {
            if (!orderedButtons.includes(btn)) {
                orderedButtons.push(btn);
            }
        });

        const orderedNodes = [];
        let buttonIndex = 0;
        Array.from(toolbar.children).forEach(child => {
            if (child.classList && child.classList.contains('toolbar-btn') && child.id !== 'organizeToolbarBtn' && child.id !== 'toolbarSaveBtn') {
                orderedNodes.push(orderedButtons[buttonIndex]);
                buttonIndex += 1;
            } else {
                orderedNodes.push(child);
            }
        });

        while (toolbar.firstChild) {
            toolbar.removeChild(toolbar.firstChild);
        }

        orderedNodes.forEach(node => toolbar.appendChild(node));
    }

    function setToolbarOrganizeMode(enabled) {
        const draggableButtons = document.querySelectorAll('.editor-toolbar .toolbar-btn:not(#organizeToolbarBtn):not(#toolbarSaveBtn):not(#toolbarEditorBtn)');
        draggableButtons.forEach(btn => {
            btn.draggable = enabled;
            btn.classList.toggle('toolbar-reorderable', enabled);
        });

        if (organizeToolbarBtn) {
            organizeToolbarBtn.classList.toggle('active', enabled);
            organizeToolbarBtn.setAttribute('aria-pressed', String(enabled));
        }
    }

    if (organizeToolbarBtn) {
        organizeToolbarBtn.addEventListener('click', () => {
            const isEnabled = organizeToolbarBtn.classList.contains('active');
            setToolbarOrganizeMode(!isEnabled);
        });

        organizeToolbarBtn.setAttribute('aria-pressed', 'false');
    }

    if (toolbarSaveBtn) {
        toolbarSaveBtn.addEventListener('click', async () => {
            const subject = articleSubject.value.trim();
            if (!subject) {
                alert(t('saveCardTitle', 'Please enter a title before saving the card.'));
                articleSubject.focus();
                return;
            }

            const saved = await saveArticleToList(subject, editor.innerHTML, { forceNew: !currentArticleId });
            if (saved) {
                hasUnsavedChanges = false;
                markAsSaved();
                showStatus(`✓ ${t('cardSaved', 'Card saved')}`, 'success');
            }
        });
    }

    if (toolbarEditorBtn) {
        toolbarEditorBtn.addEventListener('click', async () => {
            if (hasUnsavedChanges && !confirm(t('createNewCard', 'Create a new card? Unsaved changes will be lost.'))) {
                return;
            }

            currentArticleId = null;
            articleSubject.value = '';
            editor.innerHTML = '';
            updateWordCounter();
            hasUnsavedChanges = false;
            markAsSaved();
            editor.focus();
            await refreshArticlesList();
            showStatus(`✓ ${t('newCardReady', 'New card ready')}`, 'success');
        });
    }

    const toolbar = document.querySelector('.editor-toolbar');
    const editorWrapper = document.querySelector('.editor-wrapper');
    const bottomNav = document.querySelector('.bottom-nav');

    function dockToolbarToBottomNav(isCollapsed) {
        if (!toolbar || !editorWrapper || !bottomNav) return;

        if (isCollapsed) {
            if (toolbar.parentElement !== bottomNav) {
                bottomNav.appendChild(toolbar);
            }
            return;
        }

        if (toolbar.parentElement !== editorWrapper) {
            const editorArea = editorWrapper.querySelector('.editor-area');
            if (editorArea && editorArea.nextSibling) {
                editorWrapper.insertBefore(toolbar, editorArea.nextSibling);
            } else {
                editorWrapper.appendChild(toolbar);
            }
        }
    }

    if (toolbar) {
        let dragState = null;

        const isScrollbarInteraction = (event) => {
            const rect = toolbar.getBoundingClientRect();
            const nearBottomEdge = toolbar.scrollWidth > toolbar.clientWidth && event.clientY >= rect.bottom - 14;
            const nearRightEdge = toolbar.scrollHeight > toolbar.clientHeight && event.clientX >= rect.right - 14;
            return nearBottomEdge || nearRightEdge;
        };

        toolbar.addEventListener('pointerdown', (event) => {
            if (isScrollbarInteraction(event)) {
                return;
            }

            if (event.target.closest('.toolbar-btn, .toolbar-select, input, button, select')) {
                return;
            }

            if (toolbar.classList.contains('is-dragging')) {
                return;
            }

            const editorWrapper = toolbar.closest('.editor-wrapper');
            if (!editorWrapper) return;

            const rect = toolbar.getBoundingClientRect();
            const wrapperRect = editorWrapper.getBoundingClientRect();

            dragState = {
                offsetX: event.clientX - rect.left,
                offsetY: event.clientY - rect.top,
                wrapperRect,
                originLeft: rect.left - wrapperRect.left,
                originTop: rect.top - wrapperRect.top
            };

            toolbar.setPointerCapture?.(event.pointerId);
            toolbar.classList.add('is-dragging');
            toolbar.style.position = 'absolute';
            toolbar.style.left = `${dragState.originLeft}px`;
            toolbar.style.top = `${dragState.originTop}px`;
            toolbar.style.width = `${rect.width}px`;
        });

        toolbar.addEventListener('pointermove', (event) => {
            if (!dragState || !toolbar.classList.contains('is-dragging')) {
                return;
            }

            const editorWrapper = toolbar.closest('.editor-wrapper');
            if (!editorWrapper) return;

            const wrapperRect = editorWrapper.getBoundingClientRect();
            const clampedLeft = Math.min(
                Math.max(event.clientX - wrapperRect.left - dragState.offsetX, 0),
                wrapperRect.width - toolbar.offsetWidth
            );
            const clampedTop = Math.min(
                Math.max(event.clientY - wrapperRect.top - dragState.offsetY, 0),
                wrapperRect.height - toolbar.offsetHeight
            );

            toolbar.style.left = `${clampedLeft}px`;
            toolbar.style.top = `${clampedTop}px`;
        });

        toolbar.addEventListener('pointerup', () => {
            if (!dragState) return;
            toolbar.classList.remove('is-dragging');
            toolbar.style.position = '';
            toolbar.style.left = '';
            toolbar.style.top = '';
            toolbar.style.width = '';
            dragState = null;
        });

        toolbar.addEventListener('pointerleave', () => {
            if (dragState && toolbar.classList.contains('is-dragging')) {
                toolbar.classList.remove('is-dragging');
                toolbar.style.position = '';
                toolbar.style.left = '';
                toolbar.style.top = '';
                toolbar.style.width = '';
                dragState = null;
            }
        });
    }

    const toolbarReorderableButtons = document.querySelectorAll('.editor-toolbar .toolbar-btn:not(#organizeToolbarBtn)');
    toolbarReorderableButtons.forEach(btn => {
        btn.addEventListener('dragstart', (event) => {
            if (!organizeToolbarBtn || !organizeToolbarBtn.classList.contains('active')) {
                return;
            }

            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', btn.id || btn.dataset.command || '');
            }
            btn.classList.add('toolbar-dragging');
        });

        btn.addEventListener('dragover', (event) => {
            if (!organizeToolbarBtn || !organizeToolbarBtn.classList.contains('active')) {
                return;
            }
            event.preventDefault();
        });

        btn.addEventListener('drop', (event) => {
            if (!organizeToolbarBtn || !organizeToolbarBtn.classList.contains('active')) {
                return;
            }

            event.preventDefault();
            const draggedBtn = document.querySelector('.toolbar-dragging');
            if (!draggedBtn || draggedBtn === btn) {
                return;
            }

            const toolbar = btn.closest('.editor-toolbar');
            if (!toolbar) return;

            const targetRect = btn.getBoundingClientRect();
            const shouldInsertAfter = event.clientX > targetRect.left + (targetRect.width / 2);

            if (shouldInsertAfter) {
                toolbar.insertBefore(draggedBtn, btn.nextSibling);
            } else {
                toolbar.insertBefore(draggedBtn, btn);
            }

            draggedBtn.classList.remove('toolbar-dragging');
            saveToolbarOrder();
        });

        btn.addEventListener('dragend', () => {
            btn.classList.remove('toolbar-dragging');
        });
    });

    applySavedToolbarOrder();

    // ─── Utilitaires pour l'import de fichiers texte ──────────────────────
    function escapeHtml(text) {
        return (text || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    // Convertir le XML d'un fichier .odt en HTML simple (paragraphes / titres)
    function convertOdtXmlToHtml(xmlString) {
        try {
            const parser = new DOMParser();
            const xmlDoc = parser.parseFromString(xmlString, 'application/xml');

            const officeNs = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
            const textNs   = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';

            const officeText = xmlDoc.getElementsByTagNameNS(officeNs, 'text')[0] || xmlDoc.documentElement;
            if (!officeText) return '<p>(Aucun contenu lisible dans ce fichier .odt)</p>';

            const parts = [];

            function handleElement(el) {
                const local = el.localName;
                const rawText = (el.textContent || '').trim();
                if (!rawText) return;
                const safeText = escapeHtml(rawText);

                if (local === 'h') {
                    const lvlAttr = el.getAttribute('text:outline-level') || el.getAttribute('outline-level') || '1';
                    let level = parseInt(lvlAttr, 10);
                    if (!level || level < 1) level = 1;
                    if (level > 6) level = 6;
                    parts.push(`<h${level}>${safeText}</h${level}>`);
                } else if (local === 'p') {
                    parts.push(`<p>${safeText}</p>`);
                }
            }

            officeText.childNodes.forEach((node) => {
                if (node.nodeType === Node.ELEMENT_NODE && (node.localName === 'p' || node.localName === 'h') &&
                    (node.namespaceURI === textNs || !node.namespaceURI)) {
                    handleElement(node);
                }
            });

            if (!parts.length) {
                return '<p>(Aucun contenu texte trouvé dans ce fichier .odt)</p>';
            }
            return parts.join('\n');
        } catch (e) {
            console.error('Erreur conversion XML .odt → HTML', e);
            return '<p>(Erreur lors de la lecture du contenu .odt)</p>';
        }
    }

        // Extraire le HTML d'un fichier MHT (afchunk.mht généré par html-docx-js)
        function extractHtmlFromMht(mhtString) {
            try {
                if (!mhtString) return '';

                const lower = mhtString.toLowerCase();
                const idxHtml = lower.indexOf('content-type: text/html');
                if (idxHtml === -1) return '';

                // Fin des en-têtes de la partie HTML : double saut de ligne
                const sepCRLF = mhtString.indexOf('\r\n\r\n', idxHtml);
                const sepLF = mhtString.indexOf('\n\n', idxHtml);
                let start;
                if (sepCRLF !== -1 && (sepLF === -1 || sepCRLF < sepLF)) {
                    start = sepCRLF + 4;
                } else if (sepLF !== -1) {
                    start = sepLF + 2;
                } else {
                    return '';
                }

                // Limite : prochaine ligne de séparation de partie MHT
                let end = mhtString.indexOf('\n------=', start);
                const altEnd = mhtString.indexOf('\r\n------=', start);
                if (end === -1 || (altEnd !== -1 && altEnd < end)) {
                    end = altEnd;
                }
                if (end === -1) {
                    end = mhtString.length;
                }

                let qp = mhtString.substring(start, end);

                // Décodage minimal quoted-printable utilisé par html-docx-js
                qp = qp.replace(/=\r\n/g, '').replace(/=\n/g, ''); // retours à la ligne doux
                qp = qp.replace(/=3D/g, '='); // '=' encodé

                return qp.trim();
            } catch (e) {
                console.error('Erreur extraction HTML depuis MHT', e);
                return '';
            }
        }

    editor.addEventListener('input', () => {
        hasUnsavedChanges = true;
        markAsModified();
        updateWordCounter();
        scheduleAutoSave();
    });

    editor.addEventListener('keyup', () => {
        updateWordCounter();
    });

    editor.addEventListener('focus', () => {
        updateWordCounter();
    });

    articleSubject.addEventListener('input', () => {
        hasUnsavedChanges = true;
        markAsModified();
        scheduleAutoSave();
    });

    // Bouton Mode Nuit
    const appScreens = {
        editor: document.getElementById('screen-editor'),
        search: document.getElementById('screen-search'),
        theme: document.getElementById('screen-theme'),
        language: document.getElementById('screen-language'),
        account: document.getElementById('screen-account'),
        licenses: document.getElementById('screen-licenses'),
        updates: document.getElementById('screen-updates'),
        cards: document.getElementById('screen-cards'),
        music: document.getElementById('screen-music')
    };

    const settingsOverlay = document.getElementById('settingsOverlay');
    const settingsCloseBtn = document.getElementById('settingsCloseBtn');
    const settingsBtn = document.querySelector('.settings-btn');
    const settingsContent = document.querySelector('.settings-content');
    const accountBackBtn = document.getElementById('accountBackBtn');
    const languageBackBtn = document.getElementById('languageBackBtn');
    const licensesBackBtn = document.getElementById('licensesBackBtn');
    const updatesBackBtn = document.getElementById('updatesBackBtn');

    translations = {
        fr: {
            settingsTitle: 'Paramètres',
            settingsClose: 'Fermer les paramètres',
            settingsButton: 'Paramètres',
            appTitle: 'Note',
            tagline: 'Éditez vos idées',
            appearance: 'APPARENCE',
            theme: 'Thème',
            themeHint: 'Choisir l\'apparence visuelle',
            themeDark: 'Sombre',
            themeLight: 'Clair',
            language: 'Langue',
            dyslexia: 'Dyslexie',
            dyslexiaHint: 'Activer le mode de lecture adapté',
            editorSection: 'ÉDITEUR',
            spellcheck: 'Correcteur orthographique',
            spellcheckHint: 'Surlignez les fautes de frappe',
            saveSection: 'SAUVEGARDE',
            autosave: 'Sauvegarde automatique',
            autosaveHint: 'Enregistrer à chaque modification',
            accountSection: 'COMPTE',
            myAccount: 'Mon compte',
            aboutSection: 'À PROPOS',
            licenses: 'Licences',
            updates: 'Mises à jour',
            import: 'Importer',
            export: 'Exporter',
            addTitle: 'Ajouter un titre',
            backToSettings: 'Retour aux paramètres',
            accountScreenTitle: 'Compte',
            createAccount: 'Créer un compte',
            signIn: 'Se connecter',
            notConnected: 'Vous n’êtes pas connecté.',
            accountMode: 'Mode de compte',
            name: 'Nom',
            email: 'Email',
            password: 'Mot de passe',
            confirmPassword: 'Confirmer le mot de passe',
            signUp: 'S\'inscrire',
            login: 'Se connecter',
            or: 'ou',
            signOut: 'Se déconnecter',
            deleteAccount: 'Supprimer mon compte',
            licensesTitle: 'Licences',
            version: 'Version',
            versionInstalled: 'Version installée',
            appUpToDate: 'Votre application est à jour.',
            versionCheck: 'Vérification automatique de la version disponible pour l’application.',
            lastKnownVersion: 'Dernière version connue',
            status: 'État actuel',
            today: 'À jour',
            connectedAs: 'Connecté :',
            languageScreenTitle: 'Langue',
            navigationInput: 'Saisie',
            navigationCards: 'Cartes',
            navigationSearch: 'Recherche',
            navigationAccessibility: 'Accessibilité',
            navigationPlayer: 'Lecteur',
            cards: 'Cartes',
            search: 'Recherche',
            searchInMyTexts: 'Rechercher dans mes textes',
            searchQuick: 'Recherche rapide...',
            searchInText: 'Recherche dans le texte',
            accessibility: 'Accessibilité',
            player: 'Lecteur',
            inputText: 'Saisie',
            noResults: 'Aucun résultat',
            noCards: 'Aucune carte enregistrée',
            untitled: 'Sans titre',
            saveCardTitle: 'Veuillez saisir un titre avant d\'enregistrer la carte.',
            searchResultsFor: 'Recherche :',
            noSearchResultsFor: 'Aucun résultat pour :',
            showToolbar: 'Afficher la barre d’outils',
            hideToolbar: 'Masquer la barre d’outils',
            enterLinkUrl: 'Entrez l’URL du lien :',
            linkText: 'Texte du lien :',
            subjectRequired: 'Veuillez saisir un objet avant d\'ajouter l\'article.',
            unsavedChangesLeave: 'Vous avez des modifications non enregistrées. Voulez-vous vraiment quitter ?',
            wordsLabel: 'mot',
            wordsPluralLabel: 'mots',
            charsLabel: 'signe',
            charsPluralLabel: 'signes',
            toggleDarkMode: 'Basculer vers le mode sombre',
            toggleLightMode: 'Basculer vers le mode clair',
            enableDyslexiaMode: 'Activer le mode dyslexie',
            disableDyslexiaMode: 'Désactiver le mode dyslexie',
            toolbarParagraph: 'Paragraphe',
            toolbarParagraphStyle: 'Style de paragraphe',
            toolbarFontFamily: 'Police',
            toolbarFontSize: 'Taille de police',
            defaultFontOption: 'Police par défaut',
            toolbarBold: 'Gras (Ctrl+B)',
            toolbarItalic: 'Italique (Ctrl+I)',
            toolbarUnderline: 'Souligné (Ctrl+U)',
            toolbarStrike: 'Barré',
            toolbarTextColor: 'Couleur du texte',
            toolbarHighlightColor: 'Couleur de surbrillance',
            toolbarAlignLeft: 'Aligner à gauche (Ctrl+L)',
            toolbarAlignCenter: 'Centrer (Ctrl+E)',
            toolbarAlignRight: 'Aligner à droite (Ctrl+R)',
            toolbarJustify: 'Justifier (Ctrl+J)',
            toolbarBulletedList: 'Liste à puces',
            toolbarOrderedList: 'Liste numérotée',
            toolbarOutdent: 'Réduire le retrait',
            toolbarIndent: 'Augmenter le retrait',
            toolbarInsertLink: 'Insérer un lien (Ctrl+K)',
            toolbarRemoveLink: 'Supprimer le lien',
            toolbarInsertImage: 'Insérer une image',
            toolbarUndo: 'Annuler (Ctrl+Z)',
            toolbarRedo: 'Rétablir (Ctrl+Y)',
            toolbarClearFormat: 'Effacer le style',
            toolbarSourceCode: 'Code source HTML',
            toolbarSearch: 'Rechercher',
            toolbarHide: 'Masquer la barre d’outils',
            toolbarShow: 'Afficher la barre d’outils',
            toolbarOrganize: 'Organiser les boutons de la barre d’outils',
            toolbarSave: 'Enregistrer',
            toolbarNew: 'Nouveau',
            exportFormatTitle: 'Choisir le format d\'export',
            exportTo: 'Enregistrer en :',
            fileDownloadSuccess: 'Fichier "{filename}" enregistré avec succès !',
            fileDownloadCancelled: 'Sauvegarde annulée',
            fileDownloadError: 'Erreur : {message}',
            fileDownloadedToDownloads: 'Fichier téléchargé dans Téléchargements',
            exportWordUnavailable: 'Export Word indisponible hors connexion.',
            createNewArticlePrompt: 'Voulez-vous créer un nouvel article ? Les modifications non enregistrées seront perdues.',
            articleSavedStatus: 'Nouvel article créé !',
            searchStatusPrefix: 'Recherche :',
            createNewCard: 'Créer une nouvelle carte ? Les modifications non enregistrées seront perdues.',
            cardSaved: 'Carte enregistrée',
            newCardReady: 'Nouvelle carte prête',
            moveCard: 'Glisser pour déplacer la carte',
            chooseColor: 'Choisir la couleur',
            removeColor: 'Retirer la couleur',
            deleteCardConfirmation: 'Supprimer cette carte ?',
            deleteArticleConfirmation: 'Êtes-vous sûr de vouloir supprimer cet article ?',
            articleSaved: 'Article sauvegardé',
            articleDeleted: 'Article supprimé',
            createArticle: 'Voulez-vous créer un nouvel article ? Les modifications non enregistrées seront perdues.',
            loadArticleConfirmation: 'Charger cet article ? Les modifications non enregistrées seront perdues.',
            invalidateWordFile: 'Impossible de lire ce fichier Word (.docx).',
            wordFileReadError: 'Impossible de lire ce fichier Word (.docx).',
            odtImportUnavailable: 'Import OpenOffice/LibreOffice (.odt) indisponible : la librairie JSZip n\'est pas chargée.\nVérifiez que vous êtes connecté à Internet.',
            wordLibMissing: 'Import OpenOffice/LibreOffice (.odt) indisponible : la librairie JSZip n\'est pas chargée.\nVérifiez que vous êtes connecté à Internet.',
            odtReadError: 'Impossible de lire ce fichier .odt. Essayez de l\'enregistrer en .docx ou .txt.',
            selectAudio: 'Choisir une musique sur le téléphone',
            previousTrack: 'Piste précédente',
            nextTrack: 'Piste suivante',
            playPause: 'Lecture / Pause',
            volume: 'Volume',
            addYoutubeTrack: 'Ajouter une piste YouTube',
            openAudioFile: 'Ouvrir un fichier audio du téléphone',
            manageTracks: 'Gérer les pistes',
            minimizeMaximize: 'Réduire/Agrandir',
            noSavedArticles: 'Aucun article sauvegardé',
            createNewArticle: 'Créer un nouvel article ?',
            articleLoaded: 'Article chargé',
            searchPlaceholder: 'Rechercher',
            deleteAccountConfirm: 'Supprimer votre compte est définitif. Voulez-vous vraiment continuer ?',
            deleteAccountLoginRequired: 'Vous devez être connecté pour supprimer votre compte.',
            deleteAccountSuccess: 'Votre compte a bien été supprimé.',
            deleteAccountTimeout: 'Le serveur de suppression de compte ne répond pas. Réessayez dans quelques instants.',
            signOutSuccess: 'Déconnexion réussie.',
            signOutError: 'Erreur lors de la déconnexion.',
            signupSuccess: 'Compte créé avec succès. Vérifie ton email pour confirmer l’inscription.',
            loginSuccess: 'Connexion réussie.',
            loginError: 'Erreur lors de la connexion.',
            signupError: 'Erreur lors de l’inscription.',
            emailPasswordRequired: 'L’email et le mot de passe sont requis.',
            deleteAccountError: 'Erreur lors de la suppression du compte.',
            supabaseNotReady: 'Supabase n’est pas initialisé.',
            accountSyncRequired: 'Vous devez être connecté pour synchroniser vos cartes.',
            accountSyncSuccess: 'Vos cartes ont bien été enregistrées sur votre compte.',
            accountSyncError: 'Erreur lors de la synchronisation des cartes.'
        },
        en: {
            settingsTitle: 'Settings',
            settingsClose: 'Close settings',
            settingsButton: 'Settings',
            appTitle: 'Note',
            tagline: 'Write your ideas',
            appearance: 'APPEARANCE',
            theme: 'Theme',
            themeHint: 'Choose the visual style',
            themeDark: 'Dark',
            themeLight: 'Light',
            language: 'Language',
            dyslexia: 'Dyslexia',
            dyslexiaHint: 'Enable the adapted reading mode',
            editorSection: 'EDITOR',
            spellcheck: 'Spell check',
            spellcheckHint: 'Highlight typos',
            saveSection: 'SAVE',
            autosave: 'Auto-save',
            autosaveHint: 'Save on every change',
            accountSection: 'ACCOUNT',
            myAccount: 'My account',
            aboutSection: 'ABOUT',
            licenses: 'Licenses',
            updates: 'Updates',
            import: 'Import',
            export: 'Export',
            addTitle: 'Add a title',
            backToSettings: 'Back to settings',
            accountScreenTitle: 'Account',
            createAccount: 'Create account',
            signIn: 'Sign in',
            notConnected: 'You are not connected.',
            accountMode: 'Account mode',
            name: 'Name',
            email: 'Email',
            password: 'Password',
            confirmPassword: 'Confirm password',
            signUp: 'Sign up',
            login: 'Log in',
            or: 'or',
            signOut: 'Sign out',
            deleteAccount: 'Delete my account',
            licensesTitle: 'Licenses',
            version: 'Version',
            versionInstalled: 'Installed version',
            appUpToDate: 'Your application is up to date.',
            versionCheck: 'Automatic check for the latest available app version.',
            lastKnownVersion: 'Last known version',
            status: 'Current status',
            today: 'Up to date',
            connectedAs: 'Connected:',
            languageScreenTitle: 'Language',
            navigationInput: 'Input',
            navigationCards: 'Cards',
            navigationSearch: 'Search',
            navigationAccessibility: 'Accessibility',
            navigationPlayer: 'Player',
            cards: 'Cards',
            search: 'Search',
            searchInMyTexts: 'Search in my texts',
            searchQuick: 'Quick search...',
            searchInText: 'Search in text',
            accessibility: 'Accessibility',
            player: 'Player',
            inputText: 'Input',
            noResults: 'No results',
            noCards: 'No saved cards',
            untitled: 'Untitled',
            saveCardTitle: 'Please enter a title before saving the card.',
            searchResultsFor: 'Search:',
            noSearchResultsFor: 'No results for:',
            showToolbar: 'Show toolbar',
            hideToolbar: 'Hide toolbar',
            enterLinkUrl: 'Enter the link URL:',
            linkText: 'Link text:',
            subjectRequired: 'Please enter a subject before adding the article.',
            unsavedChangesLeave: 'You have unsaved changes. Do you really want to leave?',
            wordsLabel: 'word',
            wordsPluralLabel: 'words',
            charsLabel: 'character',
            charsPluralLabel: 'characters',
            toggleDarkMode: 'Switch to dark mode',
            toggleLightMode: 'Switch to light mode',
            enableDyslexiaMode: 'Enable dyslexia mode',
            disableDyslexiaMode: 'Disable dyslexia mode',
            toolbarParagraph: 'Paragraph',
            toolbarParagraphStyle: 'Paragraph style',
            toolbarFontFamily: 'Font',
            toolbarFontSize: 'Font size',
            defaultFontOption: 'Default font',
            toolbarBold: 'Bold (Ctrl+B)',
            toolbarItalic: 'Italic (Ctrl+I)',
            toolbarUnderline: 'Underline (Ctrl+U)',
            toolbarStrike: 'Strikethrough',
            toolbarTextColor: 'Text color',
            toolbarHighlightColor: 'Highlight color',
            toolbarAlignLeft: 'Align left (Ctrl+L)',
            toolbarAlignCenter: 'Center (Ctrl+E)',
            toolbarAlignRight: 'Align right (Ctrl+R)',
            toolbarJustify: 'Justify (Ctrl+J)',
            toolbarBulletedList: 'Bulleted list',
            toolbarOrderedList: 'Numbered list',
            toolbarOutdent: 'Decrease indent',
            toolbarIndent: 'Increase indent',
            toolbarInsertLink: 'Insert link (Ctrl+K)',
            toolbarRemoveLink: 'Remove link',
            toolbarInsertImage: 'Insert image',
            toolbarUndo: 'Undo (Ctrl+Z)',
            toolbarRedo: 'Redo (Ctrl+Y)',
            toolbarClearFormat: 'Clear formatting',
            toolbarSourceCode: 'HTML source code',
            toolbarSearch: 'Search',
            toolbarHide: 'Hide toolbar',
            toolbarShow: 'Show toolbar',
            toolbarOrganize: 'Organize toolbar buttons',
            toolbarSave: 'Save',
            toolbarNew: 'New',
            exportFormatTitle: 'Choose the export format',
            exportTo: 'Save as:',
            fileDownloadSuccess: 'File "{filename}" saved successfully!',
            fileDownloadCancelled: 'Save cancelled',
            fileDownloadError: 'Error: {message}',
            fileDownloadedToDownloads: 'File downloaded to Downloads',
            exportWordUnavailable: 'Word export is unavailable offline.',
            createNewArticlePrompt: 'Do you want to create a new article? Unsaved changes will be lost.',
            articleSavedStatus: 'New article created!',
            searchStatusPrefix: 'Search:',
            createNewCard: 'Create a new card? Unsaved changes will be lost.',
            cardSaved: 'Card saved',
            newCardReady: 'New card ready',
            moveCard: 'Drag to move card',
            chooseColor: 'Choose color',
            removeColor: 'Remove color',
            deleteCardConfirmation: 'Delete this card?',
            deleteArticleConfirmation: 'Are you sure you want to delete this article?',
            articleSaved: 'Article saved',
            articleDeleted: 'Article deleted',
            createArticle: 'Do you want to create a new article? Unsaved changes will be lost.',
            loadArticleConfirmation: 'Load this article? Unsaved changes will be lost.',
            invalidateWordFile: 'Unable to read this Word file (.docx).',
            wordFileReadError: 'Unable to read this Word file (.docx).',
            odtImportUnavailable: 'OpenOffice/LibreOffice (.odt) import is unavailable: the JSZip library is not loaded.\nCheck that you are connected to the internet.',
            wordLibMissing: 'OpenOffice/LibreOffice import (.odt) is unavailable: the JSZip library is not loaded.\nCheck that you are connected to the internet.',
            odtReadError: 'Unable to read this .odt file. Try saving it as .docx or .txt.',
            selectAudio: 'Choose music from your phone',
            previousTrack: 'Previous track',
            nextTrack: 'Next track',
            playPause: 'Play / Pause',
            volume: 'Volume',
            addYoutubeTrack: 'Add a YouTube track',
            openAudioFile: 'Open an audio file on your phone',
            manageTracks: 'Manage tracks',
            minimizeMaximize: 'Minimize/Maximize',
            noSavedArticles: 'No saved articles',
            createNewArticle: 'Create a new article?',
            articleLoaded: 'Article loaded',
            searchPlaceholder: 'Search',
            deleteAccountConfirm: 'Deleting your account is permanent. Do you really want to continue?',
            deleteAccountLoginRequired: 'You must be logged in to delete your account.',
            deleteAccountSuccess: 'Your account has been deleted successfully.',
            deleteAccountTimeout: 'The account deletion server is not responding. Please try again in a few moments.',
            signOutSuccess: 'Disconnection successful.',
            signOutError: 'Error while disconnecting.',
            signupSuccess: 'Account created successfully. Check your email to confirm the registration.',
            loginSuccess: 'Login successful.',
            loginError: 'Error while signing in.',
            signupError: 'Error while signing up.',
            emailPasswordRequired: 'Email and password are required.',
            deleteAccountError: 'Error while deleting the account.',
            supabaseNotReady: 'Supabase is not initialized.',
            accountSyncRequired: 'You must be connected to sync your cards.',
            accountSyncSuccess: 'Your cards have been saved to your account.',
            accountSyncError: 'Error while syncing cards.'
        }
    };

    // Charger la préférence du mode nuit
    loadDarkModePreference();
    updateWordCounter();

    function t(key, fallback = key) {
        const lang = getSettings().language === 'en' ? 'en' : 'fr';
        return translations[lang]?.[key] || translations.fr?.[key] || fallback;
    }

    function applyInterfaceTranslations() {
        const lang = getSettings().language === 'en' ? 'en' : 'fr';

        document.querySelectorAll('[data-i18n]').forEach((element) => {
            const key = element.dataset.i18n;
            const value = translations[lang]?.[key] || translations.fr?.[key];
            if (value) {
                element.textContent = value;
            }
        });

        document.querySelectorAll('[data-i18n-alt]').forEach((element) => {
            const key = element.dataset.i18nAlt;
            const value = translations[lang]?.[key] || translations.fr?.[key];
            if (value) {
                element.setAttribute('alt', value);
            }
        });

        document.querySelectorAll('[data-i18n-placeholder]').forEach((element) => {
            const key = element.dataset.i18nPlaceholder;
            const value = translations[lang]?.[key] || translations.fr?.[key];
            if (value) {
                element.placeholder = value;
            }
        });

        document.querySelectorAll('[data-i18n-aria]').forEach((element) => {
            const key = element.dataset.i18nAria;
            const value = translations[lang]?.[key] || translations.fr?.[key];
            if (value) {
                element.setAttribute('aria-label', value);
            }
        });

        document.querySelectorAll('[data-i18n-title]').forEach((element) => {
            const key = element.dataset.i18nTitle;
            const value = translations[lang]?.[key] || translations.fr?.[key];
            if (value) {
                element.setAttribute('title', value);
            }
        });

        document.querySelectorAll('.bottom-tab').forEach((button) => {
            const route = button.dataset.route;
            const keyMap = {
                editor: 'navigationInput',
                cards: 'navigationCards',
                search: 'navigationSearch',
                theme: 'navigationAccessibility',
                music: 'navigationPlayer'
            };
            const key = keyMap[route];
            const label = key ? (translations[lang]?.[key] || translations.fr?.[key]) : null;
            const textNode = button.querySelector('span');
            if (label && textNode) {
                textNode.textContent = label;
            }
            if (label) {
                button.setAttribute('aria-label', label);
            }
        });

        document.querySelectorAll('.toolbar-btn').forEach((button) => {
            const command = button.dataset.command;
            const keyMap = {
                bold: 'toolbarBold',
                italic: 'toolbarItalic',
                underline: 'toolbarUnderline',
                strikeThrough: 'toolbarStrike',
                justifyLeft: 'toolbarAlignLeft',
                justifyCenter: 'toolbarAlignCenter',
                justifyRight: 'toolbarAlignRight',
                justifyFull: 'toolbarJustify',
                insertUnorderedList: 'toolbarBulletedList',
                insertOrderedList: 'toolbarOrderedList',
                outdent: 'toolbarOutdent',
                indent: 'toolbarIndent',
                unlink: 'toolbarRemoveLink',
                removeFormat: 'toolbarClearFormat',
                undo: 'toolbarUndo',
                redo: 'toolbarRedo'
            };
            const key = keyMap[command];
            if (key) {
                const value = translations[lang]?.[key] || translations.fr?.[key];
                if (value) {
                    button.setAttribute('title', value);
                    button.setAttribute('aria-label', value);
                }
            }
        });

        const settingsButton = document.querySelector('.settings-btn');
        if (settingsButton) {
            settingsButton.setAttribute('aria-label', translations[lang]?.settingsButton || translations.fr.settingsButton);
            settingsButton.setAttribute('title', translations[lang]?.settingsButton || translations.fr.settingsButton);
        }

        const themeToggleBtn = document.getElementById('themeToggleBtn');
        if (themeToggleBtn) {
            const value = translations[lang]?.toggleDarkMode || translations.fr.toggleDarkMode;
            themeToggleBtn.setAttribute('title', value);
        }

        const dyslexiaToggleBtn = document.getElementById('dyslexiaToggleBtn');
        if (dyslexiaToggleBtn) {
            const enabled = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
            const value = enabled ? (translations[lang]?.disableDyslexiaMode || translations.fr.disableDyslexiaMode) : (translations[lang]?.enableDyslexiaMode || translations.fr.enableDyslexiaMode);
            dyslexiaToggleBtn.setAttribute('title', value);
            dyslexiaToggleBtn.setAttribute('aria-label', value);
        }

        const toolbarToggleBtn = document.getElementById('toolbarToggleBtn');
        if (toolbarToggleBtn) {
            const isCollapsed = toolbarToggleBtn.closest('.toolbar')?.classList.contains('collapsed');
            const value = isCollapsed ? (translations[lang]?.toolbarShow || translations.fr.toolbarShow) : (translations[lang]?.toolbarHide || translations.fr.toolbarHide);
            toolbarToggleBtn.setAttribute('title', value);
            toolbarToggleBtn.setAttribute('aria-label', value);
        }
    }

    function getSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem('textplaystore_settings') || '{}');
            const dyslexiaMode = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
            return {
                ...settingsState,
                ...saved,
                dyslexia: saved.dyslexia !== undefined ? !!saved.dyslexia : dyslexiaMode
            };
        } catch (error) {
            return { ...settingsState, dyslexia: localStorage.getItem('textplaystore_dyslexia_mode') === 'true' };
        }
    }

    function saveSettings(nextState) {
        const merged = { ...getSettings(), ...nextState };
        if (Object.prototype.hasOwnProperty.call(nextState, 'dyslexia')) {
            localStorage.setItem('textplaystore_dyslexia_mode', String(!!nextState.dyslexia));
        }
        localStorage.setItem('textplaystore_settings', JSON.stringify(merged));
        return merged;
    }

    function syncThemeLabel() {
        const themeBtn = document.querySelector('[data-setting="theme"]');
        if (!themeBtn) return;
        const isDarkMode = document.body.classList.contains('dark-mode');
        const themeName = isDarkMode ? t('themeDark', 'Dark') : t('themeLight', 'Light');
        themeBtn.innerHTML = `${themeName} <span>›</span>`;
    }

    function syncThemeControls() {
        const isDarkMode = document.body.classList.contains('dark-mode');
        const themeToggleBtn = document.getElementById('themeToggleBtn');
        if (themeToggleBtn) {
            themeToggleBtn.classList.toggle('is-dark', isDarkMode);
        }
        syncThemeLabel();
    }

    function syncFontSizeLabel() {
        const fontSizeBtn = document.querySelector('[data-setting="font-size"]');
        if (!fontSizeBtn) return;
        const state = getSettings();
        const value = state.fontSize || '14px';
        const label = value === '12px' ? 'Petite (12px)' : value === '16px' ? 'Grande (16px)' : 'Moyenne (14px)';
        fontSizeBtn.innerHTML = `${label} <span>›</span>`;
    }

    function syncFontFamilyLabel() {
        const fontFamilyBtn = document.querySelector('[data-setting="font-family"]');
        if (!fontFamilyBtn) return;
        const state = getSettings();
        const value = state.fontFamily || 'System Sans-Serif';
        fontFamilyBtn.innerHTML = `${value} <span>›</span>`;
    }

    function syncDefaultFormatLabel() {
        const formatBtn = document.querySelector('[data-setting="defaultFormat"]');
        if (!formatBtn) return;
        const state = getSettings();
        formatBtn.innerHTML = `${state.defaultFormat || '.txt'} <span>›</span>`;
    }

    function syncLanguageLabel() {
        const languageBtn = document.querySelector('[data-setting="language"]');
        if (!languageBtn) return;
        const state = getSettings();
        const languageName = state.language === 'en' ? 'English' : 'Français';
        languageBtn.innerHTML = `${languageName} <span>›</span>`;
    }

    function syncLanguageButtons() {
        const selectedLanguage = getSettings().language || 'fr';
        document.querySelectorAll('.language-option-btn').forEach((button) => {
            const isSelected = (button.dataset.language || 'fr') === selectedLanguage;
            button.classList.toggle('is-selected', isSelected);
            button.setAttribute('aria-pressed', String(isSelected));
        });
    }

    function compareVersions(currentVersion, latestVersion) {
        const current = String(currentVersion || '0.0.0').split('.').map(Number);
        const latest = String(latestVersion || '0.0.0').split('.').map(Number);
        const length = Math.max(current.length, latest.length);

        for (let i = 0; i < length; i += 1) {
            const a = current[i] || 0;
            const b = latest[i] || 0;
            if (a < b) return -1;
            if (a > b) return 1;
        }

        return 0;
    }

    function syncUpdateStatusLabel() {
        const updateBtn = document.querySelector('[data-setting="updates"]');
        if (!updateBtn) return;

        updateBtn.innerHTML = `<span class="settings-label">${t('updates', 'Updates')}</span><span class="settings-arrow">›</span>`;
    }

    function checkForAppUpdate() {
        const currentVersion = '1.0.0';
        const latestKnownVersion = localStorage.getItem('textplaystore_latest_version') || currentVersion;
        const status = compareVersions(currentVersion, latestKnownVersion) < 0 ? 'available' : 'up-to-date';

        localStorage.setItem('textplaystore_update_status', status);
        localStorage.setItem('textplaystore_latest_version', latestKnownVersion);
        syncUpdateStatusLabel();
        return status;
    }

    function applySettingsState() {
        const state = getSettings();

        document.querySelectorAll('.switch[data-setting]').forEach((button) => {
            const name = button.dataset.setting;
            const on = name === 'dyslexia' ? (localStorage.getItem('textplaystore_dyslexia_mode') === 'true' || !!state.dyslexia) : !!state[name];
            button.classList.toggle('is-on', on);
            button.setAttribute('aria-pressed', String(on));
            button.setAttribute('aria-label', on ? `Désactiver ${button.dataset.setting}` : `Activer ${button.dataset.setting}`);
        });

        syncThemeLabel();
        syncFontSizeLabel();
        syncFontFamilyLabel();
        syncDefaultFormatLabel();
        syncLanguageLabel();
        syncLanguageButtons();
        syncUpdateStatusLabel();

        document.documentElement.lang = state.language === 'en' ? 'en' : 'fr';
        applyInterfaceTranslations();
        document.body.classList.toggle('dark-mode', state.theme === 'dark');
        document.body.classList.toggle('light-mode', state.theme === 'light');
        document.body.classList.toggle('dyslexia-mode', localStorage.getItem('textplaystore_dyslexia_mode') === 'true' || !!state.dyslexia);
        localStorage.setItem('scribouillart_dark_mode', String(state.theme === 'dark'));
        syncThemeControls();

        const editor = document.getElementById('editor');
        if (editor) {
            editor.style.whiteSpace = state.wrap ? 'normal' : 'pre-wrap';
            editor.setAttribute('spellcheck', String(!!state.spellcheck));
        }

        if (state.lineNumbers) {
            document.body.classList.add('show-line-numbers');
        } else {
            document.body.classList.remove('show-line-numbers');
        }
    }

    function setSettingsOpen(isOpen) {
        if (!settingsOverlay) return;
        settingsOverlay.classList.toggle('hidden', !isOpen);
        settingsOverlay.setAttribute('aria-hidden', String(!isOpen));
        document.body.classList.toggle('settings-open', isOpen);

        if (isOpen && settingsContent) {
            requestAnimationFrame(() => {
                settingsContent.scrollTop = 0;
            });
        }
    }

    function syncDyslexiaControls() {
        const enabled = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
        const settingSwitch = document.querySelector('[data-setting="dyslexia"].switch');

        if (settingSwitch) {
            settingSwitch.classList.toggle('is-on', enabled);
            settingSwitch.setAttribute('aria-pressed', String(enabled));
            settingSwitch.setAttribute('aria-label', enabled ? 'Désactiver le mode dyslexie' : 'Activer le mode dyslexie');
        }

        if (dyslexiaToggleBtn) {
            dyslexiaToggleBtn.setAttribute('aria-pressed', String(enabled));
            dyslexiaToggleBtn.setAttribute('aria-label', enabled ? 'Désactiver le mode dyslexie' : 'Activer le mode dyslexie');
        }
    }

    function bindSettingsControls() {
        document.querySelectorAll('.switch[data-setting]').forEach((button) => {
            button.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const key = button.dataset.setting;
                const state = getSettings();
                if (key === 'dyslexia') {
                    const nextValue = !(localStorage.getItem('textplaystore_dyslexia_mode') === 'true' || !!state.dyslexia);
                    saveSettings({ dyslexia: nextValue });
                    localStorage.setItem('textplaystore_dyslexia_mode', String(nextValue));
                    applyDyslexiaMode();
                    applySettingsState();
                    return;
                }
                const nextValue = !state[key];
                saveSettings({ [key]: nextValue });
                applySettingsState();
            };
        });

        document.querySelectorAll('[data-setting]').forEach((button) => {
            if (button.classList.contains('switch')) return;

            button.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const key = button.dataset.setting;
                const state = getSettings();

                if (key === 'theme') {
                    const nextTheme = state.theme === 'dark' ? 'light' : 'dark';
                    saveSettings({ theme: nextTheme });
                    applySettingsState();
                    return;
                }

                if (key === 'dyslexia') {
                    const nextValue = !(localStorage.getItem('textplaystore_dyslexia_mode') === 'true' || !!state.dyslexia);
                    saveSettings({ dyslexia: nextValue });
                    applyDyslexiaMode();
                    applySettingsState();
                    return;
                }

                if (key === 'font-size') {
                    const sizes = ['12px', '14px', '16px'];
                    const current = state.fontSize || '14px';
                    const next = sizes[(sizes.indexOf(current) + 1) % sizes.length];
                    saveSettings({ fontSize: next });
                    applySettingsState();
                    return;
                }

                if (key === 'font-family') {
                    const fonts = ['System Sans-Serif', 'Georgia', 'Courier New'];
                    const current = state.fontFamily || 'System Sans-Serif';
                    const next = fonts[(fonts.indexOf(current) + 1) % fonts.length];
                    saveSettings({ fontFamily: next });
                    applySettingsState();
                    return;
                }

                if (key === 'defaultFormat') {
                    const formats = ['.txt', '.md', '.html'];
                    const current = state.defaultFormat || '.txt';
                    const next = formats[(formats.indexOf(current) + 1) % formats.length];
                    saveSettings({ defaultFormat: next });
                    applySettingsState();
                    return;
                }

                if (key === 'language') {
                    const nextLanguage = state.language === 'fr' ? 'en' : 'fr';
                    saveSettings({ language: nextLanguage });
                    applySettingsState();
                    return;
                }

                if (key === 'language') {
                    setSettingsOpen(false);
                    setRoute('language');
                    return;
                }

                if (key === 'account') {
                    setSettingsOpen(false);
                    setRoute('account');
                    return;
                }

                if (key === 'licenses') {
                    setSettingsOpen(false);
                    setRoute('licenses');
                    return;
                }

                if (key === 'updates') {
                    setSettingsOpen(false);
                    setRoute('updates');
                    return;
                }

                const labels = {
                    shortcuts: 'Ctrl+B : gras • Ctrl+I : italique • Ctrl+K : lien'
                };

                if (labels[key]) {
                    window.alert(labels[key]);
                }
            };
        });
    }

    checkForAppUpdate();
    bindSettingsControls();
    applySettingsState();

    settingsBtn?.addEventListener('click', () => {
        setSettingsOpen(true);
    });

    document.querySelector('.account-btn')?.addEventListener('click', () => {
        setSettingsOpen(false);
        setRoute('account');
    });

    languageBackBtn?.addEventListener('click', () => {
        setRoute('editor');
        setSettingsOpen(true);
    });

    accountBackBtn?.addEventListener('click', () => {
        setRoute('editor');
        setSettingsOpen(true);
    });

    licensesBackBtn?.addEventListener('click', () => {
        setRoute('editor');
        setSettingsOpen(true);
    });

    updatesBackBtn?.addEventListener('click', () => {
        setRoute('editor');
        setSettingsOpen(true);
    });

    settingsCloseBtn?.addEventListener('click', () => {
        setSettingsOpen(false);
    });

    document.querySelectorAll('.language-option-btn').forEach((button) => {
        button.addEventListener('click', () => {
            const nextLanguage = button.dataset.language || 'fr';
            const state = getSettings();
            saveSettings({ language: nextLanguage });
            applySettingsState();
            setRoute('editor');
            setSettingsOpen(true);
            if (state.language !== nextLanguage) {
                window.alert(nextLanguage === 'en' ? 'Language changed to English.' : 'Langue modifiée en français.');
            }
        });
    });

    const accountForm = document.getElementById('accountForm');
    const accountLoginForm = document.getElementById('accountLoginForm');
    const accountName = document.getElementById('accountName');
    const accountEmail = document.getElementById('accountEmail');
    const accountPassword = document.getElementById('accountPassword');
    const accountConfirmPassword = document.getElementById('accountConfirmPassword');
    const accountLoginEmail = document.getElementById('accountLoginEmail');
    const accountLoginPassword = document.getElementById('accountLoginPassword');
    const accountModeButtons = document.querySelectorAll('.account-mode-btn');
    const accountSessionStatusField = document.getElementById('accountSessionStatusField');
    const accountSessionStatus = document.getElementById('accountSessionStatus');
    const accountDisplayNameField = document.getElementById('accountDisplayNameField');
    const accountDisplayName = document.getElementById('accountDisplayName');
    const accountAvatarField = document.getElementById('accountAvatarField');
    const accountAvatarInput = document.getElementById('accountAvatarInput');
    const accountAvatarPreview = document.getElementById('accountAvatarPreview');
    const accountAvatarName = document.getElementById('accountAvatarName');
    const accountAvatarCropBtn = document.getElementById('accountAvatarCropBtn');
    const accountAvatarConfirmBtn = document.getElementById('accountAvatarConfirmBtn');
    const accountAvatarDeleteBtn = document.getElementById('accountAvatarDeleteBtn');
    const accountAvatarCropModal = document.getElementById('accountAvatarCropModal');
    const accountAvatarCropImage = document.getElementById('accountAvatarCropImage');
    const accountAvatarCropStage = document.getElementById('accountAvatarCropStage');
    const accountAvatarZoom = document.getElementById('accountAvatarZoom');
    const accountAvatarCropApplyBtn = document.getElementById('accountAvatarCropApplyBtn');
    const accountAvatarCropCancelBtn = document.getElementById('accountAvatarCropCancelBtn');
    const accountAvatarCropCloseBtn = document.getElementById('accountAvatarCropCloseBtn');
    const accountSignOutBtn = document.getElementById('accountSignOutBtn');
    const accountDeleteBtn = document.getElementById('accountDeleteBtn');
    const supabaseClient = window.noteSupabase;
    const ACCOUNT_AVATAR_ROW_ID = 'profile-avatar';
    // Le jeton d'accès accompagne CHAQUE requête. Au-delà de cette taille le serveur la rejette
    // sans réponse exploitable (« Failed to fetch »). Un jeton normal fait 1 à 2 Ko.
    const MAX_ACCESS_TOKEN_LENGTH = 12000;
    let currentAccountSession = null;
    let currentAccountMode = 'signup';

    // Pseudo et photo restent en mémoire pour la session : rien n'est conservé dans le navigateur.
    let accountNickname = '';
    let accountAvatarDataUrl = '';

    function getStoredAccountNickname() {
        return accountNickname;
    }

    function saveStoredAccountNickname(value) {
        accountNickname = (value || '').trim();
    }

    function getStoredAccountAvatar() {
        return accountAvatarDataUrl;
    }

    // La photo n'est JAMAIS écrite dans les métadonnées du compte (user_metadata) : elles sont
    // recopiées dans le jeton d'accès, et une photo en alourdit assez pour bloquer toutes les requêtes.
    // Elle est enregistrée dans la table user_media, comme les autres données de l'utilisateur.
    async function syncStoredAccountAvatarToSupabase(dataUrl, options = {}) {
        if (!supabaseClient || !currentAccountSession) return false;
        const userId = currentAccountSession.user.id;

        try {
            if (dataUrl) {
                const now = new Date().toISOString();
                const { data, error } = await supabaseClient
                    .from('user_media')
                    .upsert({
                        id: ACCOUNT_AVATAR_ROW_ID,
                        user_id: userId,
                        type: 'avatar',
                        title: 'Photo de profil',
                        source: 'profile',
                        payload: { avatar: dataUrl },
                        sortOrder: -1,
                        createdAt: now,
                        updatedAt: now
                    }, { onConflict: 'user_id,id' })
                    .select('id');

                if (error) throw error;
                if (!data || !data.length) throw new Error('Le serveur n’a pas confirmé l’enregistrement.');
            } else {
                const { error } = await supabaseClient
                    .from('user_media')
                    .delete()
                    .eq('user_id', userId)
                    .eq('id', ACCOUNT_AVATAR_ROW_ID);

                if (error) throw error;
            }
            return true;
        } catch (error) {
            if (!options.silent) {
                _reportCloudError('La photo de profil n’a pas pu être enregistrée sur votre compte.', error);
            }
            return false;
        }
    }

    async function restoreStoredAccountAvatarFromSupabase(session) {
        let avatar = '';

        try {
            const { data, error } = await supabaseClient
                .from('user_media')
                .select('payload')
                .eq('user_id', session.user.id)
                .eq('id', ACCOUNT_AVATAR_ROW_ID)
                .limit(1);

            if (error) throw error;
            avatar = (data && data[0] && data[0].payload && data[0].payload.avatar) || '';
        } catch (error) {
            console.warn('Photo de profil du compte indisponible', error);
        }

        // Anciennes versions : la photo était stockée dans les métadonnées du compte.
        // On la reprend dans la table, puis on tente de la retirer des métadonnées.
        const legacyAvatar = (session.user.user_metadata && session.user.user_metadata.avatar) || '';
        if (legacyAvatar) {
            if (!avatar) {
                avatar = legacyAvatar;
                await syncStoredAccountAvatarToSupabase(legacyAvatar, { silent: true });
            }
            try {
                await supabaseClient.auth.updateUser({ data: { avatar: null } });
            } catch (error) {
                console.warn('Photo de profil à retirer des métadonnées du compte', error);
            }
        }

        saveStoredAccountAvatar(avatar);
        pendingAvatarDataUrl = avatar;
        applyStoredAccountAvatar();
    }

    function saveStoredAccountAvatar(dataUrl) {
        accountAvatarDataUrl = dataUrl || '';
    }

    function applyStoredAccountAvatar() {
        const avatar = getStoredAccountAvatar();
        const accountBtnImg = document.querySelector('.account-btn img');

        if (accountBtnImg) {
            accountBtnImg.src = avatar || 'assets/icons/profil.png';
        }

        if (accountAvatarPreview) {
            accountAvatarPreview.src = avatar || 'assets/icons/profil.png';
        }

        if (accountAvatarName) {
            accountAvatarName.textContent = avatar ? 'Image sélectionnée' : 'Aucune image sélectionnée';
        }
    }

    function updateConnectedDisplayName(session) {
        if (!accountDisplayNameField || !accountDisplayName) return;

        const fallbackName = session?.user?.user_metadata?.nickname
            || session?.user?.user_metadata?.full_name
            || session?.user?.email?.split('@')[0]
            || 'Utilisateur';

        accountDisplayName.value = getStoredAccountNickname() || fallbackName;
        accountDisplayNameField.classList.toggle('hidden', !session);
    }

    let nicknameSaveTimer = null;

    accountDisplayName?.addEventListener('input', () => {
        const value = (accountDisplayName.value || '').trim();
        saveStoredAccountNickname(value);

        if (!supabaseClient || !currentAccountSession) return;

        // Une seule requête une fois la saisie terminée (et non une par lettre tapée).
        clearTimeout(nicknameSaveTimer);
        nicknameSaveTimer = setTimeout(async () => {
            try {
                await supabaseClient.auth.updateUser({
                    data: {
                        nickname: value || null
                    }
                });
            } catch (error) {
                console.warn('Impossible de sauvegarder le pseudo dans le compte Supabase', error);
            }
        }, 800);
    });

    let pendingAvatarDataUrl = '';
    let cropAvatarSource = '';
    const cropAvatarState = {
        zoom: 1,
        panX: 0,
        panY: 0,
        dragging: false,
        startX: 0,
        startY: 0,
        startPanX: 0,
        startPanY: 0
    };

    function clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

    function applyCropAvatarTransform() {
        if (!accountAvatarCropImage) return;
        const nextScale = Number(cropAvatarState.zoom) || 1;
        const nextX = clamp(Number(cropAvatarState.panX) || 0, -120, 120);
        const nextY = clamp(Number(cropAvatarState.panY) || 0, -120, 120);
        accountAvatarCropImage.style.transform = `translate(${nextX}px, ${nextY}px) scale(${nextScale})`;
    }

    function openAvatarCropModal(dataUrl) {
        cropAvatarSource = dataUrl || '';
        cropAvatarState.zoom = 1;
        cropAvatarState.panX = 0;
        cropAvatarState.panY = 0;
        cropAvatarState.dragging = false;

        if (accountAvatarCropImage) {
            accountAvatarCropImage.src = cropAvatarSource;
        }

        if (accountAvatarZoom) {
            accountAvatarZoom.value = String(cropAvatarState.zoom);
        }

        applyCropAvatarTransform();

        if (accountAvatarCropModal) {
            accountAvatarCropModal.classList.remove('hidden');
        }
    }

    function closeAvatarCropModal() {
        if (accountAvatarCropModal) {
            accountAvatarCropModal.classList.add('hidden');
        }
        cropAvatarSource = '';
    }

    function openAvatarCropForSelectedImage() {
        const source = pendingAvatarDataUrl || getStoredAccountAvatar();
        if (!source) return;
        openAvatarCropModal(source);
    }

    function buildCroppedAvatarDataUrl(dataUrl) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => {
                try {
                    const size = 512;
                    const canvas = document.createElement('canvas');
                    canvas.width = size;
                    canvas.height = size;
                    const context = canvas.getContext('2d');

                    if (!context) {
                        resolve(dataUrl);
                        return;
                    }

                    const stageSize = size;
                    const naturalWidth = image.naturalWidth || size;
                    const naturalHeight = image.naturalHeight || size;
                    const zoom = Number(cropAvatarState.zoom) || 1;
                    const panX = clamp(Number(cropAvatarState.panX) || 0, -120, 120);
                    const panY = clamp(Number(cropAvatarState.panY) || 0, -120, 120);

                    const baseScale = Math.min(stageSize / naturalWidth, stageSize / naturalHeight);
                    const renderWidth = naturalWidth * baseScale * zoom;
                    const renderHeight = naturalHeight * baseScale * zoom;
                    const offsetX = (stageSize - renderWidth) / 2 + panX;
                    const offsetY = (stageSize - renderHeight) / 2 + panY;

                    const sourceX = clamp(((-offsetX) / Math.max(renderWidth, 1)) * naturalWidth, 0, naturalWidth);
                    const sourceY = clamp(((-offsetY) / Math.max(renderHeight, 1)) * naturalHeight, 0, naturalHeight);
                    const sourceWidth = clamp((stageSize / Math.max(renderWidth, 1)) * naturalWidth, 0, naturalWidth - sourceX);
                    const sourceHeight = clamp((stageSize / Math.max(renderHeight, 1)) * naturalHeight, 0, naturalHeight - sourceY);

                    context.fillStyle = '#000000';
                    context.fillRect(0, 0, size, size);
                    context.drawImage(
                        image,
                        sourceX,
                        sourceY,
                        sourceWidth,
                        sourceHeight,
                        0,
                        0,
                        size,
                        size
                    );

                    // Photo de profil : 256 px suffisent et la gardent légère (≈ 15 Ko).
                    const avatarSize = 256;
                    const smallCanvas = document.createElement('canvas');
                    smallCanvas.width = avatarSize;
                    smallCanvas.height = avatarSize;
                    const smallContext = smallCanvas.getContext('2d');
                    if (!smallContext) {
                        resolve(canvas.toDataURL('image/jpeg', 0.8));
                        return;
                    }
                    smallContext.drawImage(canvas, 0, 0, avatarSize, avatarSize);
                    resolve(smallCanvas.toDataURL('image/jpeg', 0.85));
                } catch (error) {
                    reject(error);
                }
            };
            image.onerror = () => reject(new Error('Impossible de traiter l’image.'));
            image.src = dataUrl;
        });
    }

    accountAvatarInput?.addEventListener('change', (event) => {
        const file = event.target.files && event.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = () => {
            const dataUrl = String(reader.result || '');
            if (!dataUrl) return;
            openAvatarCropModal(dataUrl);
        };
        reader.readAsDataURL(file);
    });

    accountAvatarZoom?.addEventListener('input', (event) => {
        cropAvatarState.zoom = Number(event.target.value) || 1;
        applyCropAvatarTransform();
    });

    accountAvatarCropStage?.addEventListener('pointerdown', (event) => {
        cropAvatarState.dragging = true;
        cropAvatarState.startX = event.clientX;
        cropAvatarState.startY = event.clientY;
        cropAvatarState.startPanX = cropAvatarState.panX;
        cropAvatarState.startPanY = cropAvatarState.panY;
        accountAvatarCropStage.setPointerCapture?.(event.pointerId);
    });

    accountAvatarCropStage?.addEventListener('pointermove', (event) => {
        if (!cropAvatarState.dragging) return;
        const deltaX = event.clientX - cropAvatarState.startX;
        const deltaY = event.clientY - cropAvatarState.startY;
        cropAvatarState.panX = clamp(cropAvatarState.startPanX + deltaX * 0.8, -120, 120);
        cropAvatarState.panY = clamp(cropAvatarState.startPanY + deltaY * 0.8, -120, 120);
        applyCropAvatarTransform();
    });

    accountAvatarCropStage?.addEventListener('pointerup', () => {
        cropAvatarState.dragging = false;
    });

    accountAvatarCropStage?.addEventListener('pointerleave', () => {
        cropAvatarState.dragging = false;
    });

    accountAvatarCropApplyBtn?.addEventListener('click', async () => {
        if (!cropAvatarSource) return;

        try {
            const croppedDataUrl = await buildCroppedAvatarDataUrl(cropAvatarSource);
            pendingAvatarDataUrl = croppedDataUrl;
            if (accountAvatarPreview) {
                accountAvatarPreview.src = pendingAvatarDataUrl;
            }
            if (accountAvatarName) {
                accountAvatarName.textContent = 'Image sélectionnée';
            }
            closeAvatarCropModal();
        } catch (error) {
            console.warn('Impossible de recadrer l’image', error);
        }
    });

    accountAvatarCropCancelBtn?.addEventListener('click', () => {
        closeAvatarCropModal();
    });

    accountAvatarCropCloseBtn?.addEventListener('click', () => {
        closeAvatarCropModal();
    });

    accountAvatarCropBtn?.addEventListener('click', () => {
        openAvatarCropForSelectedImage();
    });

    accountAvatarConfirmBtn?.addEventListener('click', async () => {
        if (!pendingAvatarDataUrl) {
            return;
        }

        saveStoredAccountAvatar(pendingAvatarDataUrl);
        await syncStoredAccountAvatarToSupabase(pendingAvatarDataUrl);
        applyStoredAccountAvatar();
    });

    accountAvatarDeleteBtn?.addEventListener('click', async () => {
        pendingAvatarDataUrl = '';
        saveStoredAccountAvatar('');
        await syncStoredAccountAvatarToSupabase('');
        applyStoredAccountAvatar();
        if (accountAvatarInput) {
            accountAvatarInput.value = '';
        }
    });

    function updateAccountSessionButtons(mode, isSignedIn) {
        const showSessionButtons = isSignedIn && mode === 'signin';
        accountSignOutBtn?.classList.toggle('hidden', !showSessionButtons);
        accountDeleteBtn?.classList.toggle('hidden', !showSessionButtons);
    }

    // Identifiant du dernier compte appliqué. `undefined` tant qu'aucune session n'a été évaluée.
    // Les évènements d'authentification répétés (retour sur l'onglet, renouvellement du jeton)
    // concernent le même compte : ils ne doivent jamais recharger ni effacer les données.
    let appliedAccountUserId;

    async function loadAccountData() {
        if (currentAccountSession) {
            await restoreStoredAccountAvatarFromSupabase(currentAccountSession);
        }

        try {
            await _cardsReload();
        } catch (error) {
            _reportCloudError('Vos cartes n’ont pas pu être chargées depuis votre compte.', error);
        }

        currentArticleId = null;
        await refreshArticlesList();
        renderCardsScreen();

        // musique.js est chargé après ce fichier : on attend qu'il soit prêt avant de charger les pistes.
        for (let attempt = 0; attempt < 100 && !window.loadTracksFromAccount; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        try {
            await window.loadTracksFromAccount?.();
        } catch (error) {
            _reportCloudError('Vos pistes n’ont pas pu être chargées depuis votre compte.', error);
        }
    }

    // Vérifie que le jeton de connexion reste utilisable. S'il est démesuré (ancienne photo de profil
    // stockée dans les métadonnées du compte), on tente d'en obtenir un nouveau ; sinon la session est inutilisable.
    let lastOversizedTokenAlertAt = 0;

    async function ensureUsableSession(session) {
        if ((session?.access_token || '').length <= MAX_ACCESS_TOKEN_LENGTH) return session;

        try {
            const { data } = await supabaseClient.auth.refreshSession();
            if (data?.session && (data.session.access_token || '').length <= MAX_ACCESS_TOKEN_LENGTH) {
                return data.session;
            }
        } catch (error) {
            console.warn('Renouvellement du jeton impossible', error);
        }
        return null;
    }

    async function applyAccountSession(session) {
        let userId = session?.user?.id || null;

        if (userId === appliedAccountUserId) return;
        appliedAccountUserId = userId;

        if (userId) {
            const usableSession = await ensureUsableSession(session);
            if (!usableSession) {
                appliedAccountUserId = null;
                userId = null;
                // Le renouvellement du jeton déclenche un second évènement : un seul message suffit.
                if (Date.now() - lastOversizedTokenAlertAt > 10000) {
                    lastOversizedTokenAlertAt = Date.now();
                    window.alert(
                        'Votre compte contient une photo de profil trop volumineuse, enregistrée par une ancienne version de l’application. ' +
                        'Elle empêche toute communication avec le serveur.\n\n' +
                        'Exécutez le script supabase/fix-oversized-avatar.sql dans Supabase (SQL Editor), puis reconnectez-vous.'
                    );
                }
                await signOutLocally();
            }
        }

        if (!userId) {
            await clearAccountBoundLocalContent();
            await syncAccountSessionState();
            setAccountGateActive(true);
            setRoute('account');
            return;
        }

        _setCloudUser(userId);
        await syncAccountSessionState();
        await loadAccountData();
        setAccountGateActive(false);
        setRoute('editor');
        importLegacyDataInBackground(userId);
    }

    // Reprise des anciennes cartes locales : en arrière-plan, sans jamais bloquer l'application.
    async function importLegacyDataInBackground(userId) {
        try {
            await _importLegacyCards();
            if (userId === appliedAccountUserId) {
                await refreshArticlesList();
                renderCardsScreen();
            }
        } catch (error) {
            console.warn('Import des anciennes cartes locales reporté', error);
        }
    }

    setAccountMode('signup');

    function setAccountMode(mode) {
        const isSignedIn = Boolean(currentAccountSession);
        const isSignup = mode === 'signup';
        currentAccountMode = mode;

        accountModeButtons.forEach((button) => {
            const isSelected = button.dataset.accountMode === mode;
            button.classList.toggle('is-active', isSelected);
            button.setAttribute('aria-selected', String(isSelected));
        });

        if (isSignedIn) {
            accountForm?.classList.add('hidden');
            accountLoginForm?.classList.add('hidden');
            accountForm?.setAttribute('aria-hidden', 'true');
            accountLoginForm?.setAttribute('aria-hidden', 'true');
            accountSignOutBtn?.classList.remove('hidden');
            accountDeleteBtn?.classList.remove('hidden');
            return;
        }

        accountForm?.classList.toggle('hidden', !isSignup);
        accountLoginForm?.classList.toggle('hidden', isSignup);
        accountForm?.setAttribute('aria-hidden', String(!isSignup));
        accountLoginForm?.setAttribute('aria-hidden', String(isSignup));

        updateAccountSessionButtons(mode, false);
    }

    async function syncAccountSessionState() {
        if (!supabaseClient) return;

        const { data } = await supabaseClient.auth.getSession();
        const session = data?.session;
        currentAccountSession = session || null;
        const displayEmail = session?.user?.email || 'Utilisateur';

        if (accountSessionStatus) {
            accountSessionStatus.value = session ? displayEmail : '';
        }

        if (accountSessionStatusField) {
            accountSessionStatusField.classList.toggle('hidden', !session);
        }

        if (accountDisplayNameField && accountDisplayName) {
            updateConnectedDisplayName(session);
        }

        if (accountAvatarField) {
            accountAvatarField.classList.toggle('hidden', !session);
        }

        applyStoredAccountAvatar();

        const isSignedIn = Boolean(session);

        if (isSignedIn) {
            currentAccountMode = 'signin';
            accountForm?.classList.add('hidden');
            accountLoginForm?.classList.add('hidden');
            accountForm?.setAttribute('aria-hidden', 'true');
            accountLoginForm?.setAttribute('aria-hidden', 'true');
            accountModeButtons.forEach((button) => {
                const isSelected = button.dataset.accountMode === 'signin';
                button.classList.toggle('is-active', isSelected);
                button.setAttribute('aria-selected', String(isSelected));
            });
            accountSignOutBtn?.classList.remove('hidden');
            accountDeleteBtn?.classList.remove('hidden');
            return;
        }

        const nextMode = currentAccountMode === 'signin' ? 'signin' : 'signup';
        setAccountMode(nextMode);
        updateAccountSessionButtons(nextMode, false);
    }

    // Vide tout ce qui appartient au compte précédent (mémoire et affichage).
    // Rien n'est conservé dans le navigateur : les données restent sur Supabase.
    async function clearAccountBoundLocalContent() {
        clearTimeout(autoSaveTimer);
        pendingAvatarDataUrl = '';
        saveStoredAccountAvatar('');
        saveStoredAccountNickname('');
        try {
            // Anciennes versions : pseudo et photo étaient copiés dans le navigateur.
            localStorage.removeItem('note.account.avatar');
            localStorage.removeItem('note.account.displayName');
        } catch (error) {
            console.warn('Nettoyage des anciennes données de profil impossible', error);
        }
        applyStoredAccountAvatar();
        _setCloudUser(null);
        currentAccountSession = null;
        currentArticleId = null;
        if (articleSubject) articleSubject.value = '';
        if (editor) editor.innerHTML = '';
        updateWordCounter();
        hasUnsavedChanges = false;
        markAsSaved();
        window.clearLocalMediaCache?.();
        await refreshArticlesList();
        renderCardsScreen();
        if (searchResultsList) searchResultsList.innerHTML = '';
    }

    async function deleteCurrentAccount() {
        if (!supabaseClient) {
            window.alert(t('supabaseNotReady', 'Supabase is not initialized.'));
            return;
        }

        const confirmed = window.confirm(t('deleteAccountConfirm', 'Deleting your account is permanent. Do you really want to continue?'));
        if (!confirmed) return;

        const { data: { session } } = await supabaseClient.auth.getSession();
        const accessToken = session?.access_token;

        if (!accessToken) {
            window.alert(t('deleteAccountLoginRequired', 'You must be logged in to delete your account.'));
            return;
        }

        try {
            // La suppression d'un compte nécessite les droits admin Supabase (service role),
            // donc elle doit passer par le backend, jamais par le client anon.
            // L'instance gratuite Render peut mettre jusqu'à 50s à se réveiller après inactivité.
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 60000);

            let response;
            try {
                response = await fetch(`${BACKEND_API_BASE_URL}/api/delete-account`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${accessToken}`
                    },
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timeoutId);
            }

            const result = await response.json().catch(() => ({}));

            if (!response.ok) {
                throw new Error(result.error || 'Erreur lors de la suppression du compte.');
            }

            // Compte supprimé : on efface aussi ses données (au mieux, le jeton reste valide un court instant).
            try {
                await Promise.all([
                    supabaseClient.from('user_cards').delete().eq('user_id', session.user.id),
                    supabaseClient.from('user_media').delete().eq('user_id', session.user.id)
                ]);
            } catch (purgeError) {
                console.warn('Nettoyage des données du compte supprimé impossible', purgeError);
            }

            await signOutLocally();
            await applyAccountSession(null);
            window.alert(t('deleteAccountSuccess', 'Your account has been deleted successfully.'));
        } catch (error) {
            const isTimeout = error.name === 'AbortError';
            window.alert(isTimeout
                ? t('deleteAccountTimeout', 'The account deletion server is not responding. Please try again in a few moments.')
                : (error.message || t('deleteAccountError', 'Error while deleting the account.')));
        }
    }

    // Déconnexion locale : ne dépend d'aucune requête réseau, elle ne peut donc pas échouer.
    async function signOutLocally() {
        let error = null;
        try {
            const result = await supabaseClient.auth.signOut({ scope: 'local' });
            error = result?.error || null;
        } catch (signOutError) {
            error = signOutError;
        }

        if (error) {
            console.warn('Déconnexion Supabase signalée en erreur, nettoyage manuel de la session', error);
            try {
                for (const key of Object.keys(localStorage)) {
                    if (key.startsWith('sb-') && key.endsWith('-auth-token')) {
                        localStorage.removeItem(key);
                    }
                }
            } catch (storageError) {
                console.warn('Impossible de nettoyer la session locale', storageError);
            }
        }
    }

    accountModeButtons.forEach((button) => {
        button.addEventListener('click', () => {
            setAccountMode(button.dataset.accountMode || 'signup');
        });
    });

    if (accountSignOutBtn && supabaseClient) {
        accountSignOutBtn.addEventListener('click', async () => {
            currentAccountMode = 'signin';
            await signOutLocally();
            accountForm?.reset();
            accountLoginForm?.reset();
            await applyAccountSession(null);
        });
    }

    if (accountDeleteBtn) {
        accountDeleteBtn.addEventListener('click', deleteCurrentAccount);
    }

    function setAccountGateActive(isActive) {
        document.body.classList.toggle('account-gate-active', isActive);
        accountBackBtn?.classList.toggle('hidden', isActive);
    }

    function clearStartupLock() {
        document.body.classList.remove('startup-locked');
    }

    async function initAccountSession() {
        document.body.classList.add('startup-locked');

        try {
            if (!supabaseClient) {
                setAccountGateActive(true);
                setRoute('account');
                return;
            }

            const { data } = await supabaseClient.auth.getSession();
            await applyAccountSession(data?.session || null);
        } catch (error) {
            console.error('Initialisation du compte impossible', error);
            setAccountGateActive(true);
            setRoute('account');
        } finally {
            clearStartupLock();
        }
    }

    if (accountForm && supabaseClient) {
        accountForm.addEventListener('submit', async (event) => {
            event.preventDefault();

            const name = (accountName?.value || '').trim();
            const email = (accountEmail?.value || '').trim();
            const password = accountPassword?.value || '';
            const confirmPassword = accountConfirmPassword?.value || '';

            if (!name || !email || !password || !confirmPassword) {
                window.alert(t('allFieldsRequired', 'All fields are required.'));
                return;
            }

            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                window.alert(t('invalidEmail', 'The email address is invalid.'));
                return;
            }

            if (password.length < 8) {
                window.alert(t('passwordMinLength', 'The password must contain at least 8 characters.'));
                return;
            }

            if (password !== confirmPassword) {
                window.alert(t('passwordMismatch', 'The passwords do not match.'));
                return;
            }

            const { error } = await supabaseClient.auth.signUp({
                email,
                password,
                options: {
                    data: {
                        full_name: name
                    },
                    emailRedirectTo: new URL(window.location.pathname, window.location.origin).href
                }
            });

            if (error) {
                window.alert(error.message || t('signupError', 'Error while signing up.'));
                return;
            }

            window.alert(t('signupSuccess', 'Account created successfully. Check your email to confirm the registration.'));
            accountForm.reset();
        });
    }

    if (accountLoginForm && supabaseClient) {
        accountLoginForm.addEventListener('submit', async (event) => {
            event.preventDefault();

            const email = (accountLoginEmail?.value || '').trim();
            const password = accountLoginPassword?.value || '';

            if (!email || !password) {
                window.alert(t('emailPasswordRequired', 'Email and password are required.'));
                return;
            }

            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                window.alert(t('invalidEmail', 'The email address is invalid.'));
                return;
            }

            const { data, error } = await supabaseClient.auth.signInWithPassword({
                email,
                password
            });

            if (error) {
                window.alert(error.message || t('loginError', 'Error while signing in.'));
                return;
            }

            accountLoginForm.reset();
            await applyAccountSession(data?.session || null);
        });
    }

    if (supabaseClient) {
        // Callback synchrone : on ne doit jamais attendre un appel Supabase à l'intérieur
        // (risque de blocage documenté). Le travail est reporté, et les évènements qui
        // concernent le même compte (retour sur l'onglet, jeton renouvelé) sont ignorés.
        supabaseClient.auth.onAuthStateChange((event, session) => {
            if (event === 'INITIAL_SESSION') return;
            setTimeout(() => { applyAccountSession(session); }, 0);
        });
        initAccountSession();
    }

    settingsOverlay?.addEventListener('click', (event) => {
        if (event.target === settingsOverlay) {
            setSettingsOpen(false);
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && settingsOverlay && !settingsOverlay.classList.contains('hidden')) {
            setSettingsOpen(false);
        }
    });

    function setRoute(route) {
        if (!route || !appScreens || !appScreens[route]) {
            return;
        }

        setSettingsOpen(false);

        Object.entries(appScreens).forEach(([key, screen]) => {
            if (!screen) return;
            screen.classList.toggle('active', key === route);
        });

        bottomTabs.forEach((button) => {
            if (!button.dataset || !button.dataset.route) return;
            button.classList.toggle('active', button.dataset.route === route);
        });

        if (route === 'account' && supabaseClient) {
            syncAccountSessionState();
        }

        if (route === 'editor') {
            document.getElementById('editor')?.focus();
        }

        if (route === 'search') {
            globalSearchInput?.focus();
            renderSearchResults();
        }

        if (route === 'cards') {
            renderCardsScreen();
        }
    }

    function renderSearchResults() {
        if (!searchResultsList) return;
        const query = (globalSearchInput?.value || '').trim().toLowerCase();

        _dbGetAll().then((articles) => {
            const filtered = !query
                ? articles
                : articles.filter((article) => {
                    const haystack = `${article.subject || ''} ${article.preview || ''} ${article.content || ''}`.toLowerCase();
                    return haystack.includes(query);
                });

            if (!filtered.length) {
                searchResultsList.innerHTML = `<div class="screen-empty">${t('noResults', 'No results')}</div>`;
                return;
            }

            searchResultsList.innerHTML = filtered.map((article) => `
                <button class="screen-item" type="button" data-article-id="${article.id}">
                    <span class="screen-item-title">${escapeHtml(article.subject || t('untitled', 'Untitled'))}</span>
                    <span class="screen-item-meta">${escapeHtml(article.date || '')}</span>
                </button>
            `).join('');

            searchResultsList.querySelectorAll('.screen-item').forEach((button) => {
                button.addEventListener('click', async () => {
                    const articleId = Number(button.dataset.articleId);
                    await loadArticleFromList(articleId);
                    setRoute('editor');
                });
            });
        });
    }

    function renderCardsScreen() {
        if (!cardsScreenList) return;

        _dbGetAll().then((articles) => {
            if (!articles.length) {
                cardsScreenList.innerHTML = `<div class="screen-empty">${t('noCards', 'No saved cards')}</div>`;
                return;
            }

            cardsScreenList.innerHTML = articles.map((article) => {
                const cardColor = article.color || '#2f8b8d';
                const cardStyle = article.color
                    ? `--card-color: ${cardColor}; background: linear-gradient(90deg, ${hexToRgba(cardColor, 0.22)} 0%, rgba(255,255,255,0.02) 38%, rgba(255,255,255,0.03) 100%); border-color: ${hexToRgba(cardColor, 0.55)};`
                    : '--card-color: transparent; background: rgba(255,255,255,0.03); border-color: rgba(255,255,255,0.06);';

                return `
                    <div class="screen-item card-item ${article.color ? 'has-color' : ''}" data-article-id="${article.id}" style="${cardStyle}">
                        <button class="screen-item-main" type="button" data-article-id="${article.id}">
                            <span class="screen-item-title">${escapeHtml(article.subject || t('untitled', 'Untitled'))}</span>
                            <span class="screen-item-meta">${escapeHtml(article.preview || '')}</span>
                        </button>
                        <button class="card-drag-btn" type="button" data-article-id="${article.id}" aria-label="${t('moveCard', 'Drag to move card')}" aria-grabbed="false" title="${t('moveCard', 'Drag to move card')}">
                            <img src="assets/glisser.png" alt="" width="18" height="18">
                        </button>
                        <button class="card-open-btn" type="button" data-article-id="${article.id}" aria-label="${t('chooseColor', 'Choose color')}" title="${t('chooseColor', 'Choose color')}" style="${article.color ? `border-color: ${hexToRgba(cardColor, 0.7)}; background: ${hexToRgba(cardColor, 0.14)};` : ''}">▾</button>
                        <button class="card-delete-btn" type="button" data-article-id="${article.id}" aria-label="${t('deleteCardConfirmation', 'Delete this card?')}" title="${t('deleteCardConfirmation', 'Delete this card?')}">×</button>
                    </div>
                `;
            }).join('');

            let suppressCardOpen = false;

            cardsScreenList.querySelectorAll('.screen-item').forEach((item) => {
                const trigger = item.querySelector('.screen-item-main');
                const openTrigger = item.querySelector('.card-open-btn');
                const openCard = async () => {
                    const articleId = Number(item.dataset.articleId || trigger?.dataset.articleId);
                    if (!articleId) return;
                    await loadArticleFromList(articleId);
                    setRoute('editor');
                };

                item.addEventListener('click', async (event) => {
                    if (suppressCardOpen) return;
                    if (event.target.closest('.card-drag-btn, .card-delete-btn, .card-open-btn, .card-color-option')) return;
                    if (event.target.closest('.card-color-menu')) return;
                    await openCard();
                });

                if (trigger) {
                    trigger.addEventListener('click', async (event) => {
                        event.stopPropagation();
                        if (suppressCardOpen) return;
                        await openCard();
                    });
                }

                if (openTrigger) {
                    openTrigger.addEventListener('click', async (event) => {
                        event.stopPropagation();
                        const articleId = Number(openTrigger.dataset.articleId);
                        const menu = document.createElement('div');
                        menu.className = 'card-color-menu';

                        const colors = [
                            '#ef4444', '#f59e0b', '#10b981', '#3b82f6',
                            '#8b5cf6', '#ec4899', '#f97316', '#94a3b8'
                        ];

                        const currentArticle = (await _dbGetAll()).find((article) => article.id === articleId);
                        colors.forEach((color) => {
                            const option = document.createElement('button');
                            option.type = 'button';
                            option.className = 'card-color-option';
                            option.title = `${t('chooseColor', 'Choose color')}`;
                            option.dataset.color = color;
                            option.style.background = color;
                            option.setAttribute('aria-label', `${t('chooseColor', 'Choose color')} ${color}`);
                            if (currentArticle?.color === color) {
                                option.classList.add('selected');
                            }
                            option.addEventListener('click', async (colorEvent) => {
                                colorEvent.stopPropagation();
                                const articleList = await _dbGetAll();
                                const articleToUpdate = articleList.find((entry) => entry.id === articleId);
                                if (!articleToUpdate) return;
                                articleToUpdate.color = color;
                                try {
                                    await _dbPut(articleToUpdate);
                                } catch (error) {
                                    _reportCloudError('La couleur n’a pas pu être enregistrée sur votre compte.', error);
                                }
                                menu.remove();
                                renderCardsScreen();
                            });
                            menu.appendChild(option);
                        });

                        const clearButton = document.createElement('button');
                        clearButton.type = 'button';
                        clearButton.className = 'card-color-option clear';
                        clearButton.title = t('removeColor', 'Remove color');
                        clearButton.setAttribute('aria-label', t('removeColor', 'Remove color'));
                        clearButton.textContent = '×';
                        if (!currentArticle?.color) {
                            clearButton.classList.add('selected');
                        }
                        clearButton.addEventListener('click', async (colorEvent) => {
                            colorEvent.stopPropagation();
                            const articleList = await _dbGetAll();
                            const articleToUpdate = articleList.find((entry) => entry.id === articleId);
                            if (!articleToUpdate) return;
                            articleToUpdate.color = '';
                            try {
                                await _dbPut(articleToUpdate);
                            } catch (error) {
                                _reportCloudError('La couleur n’a pas pu être enregistrée sur votre compte.', error);
                            }
                            menu.remove();
                            renderCardsScreen();
                        });
                        menu.appendChild(clearButton);

                        document.querySelectorAll('.card-color-menu').forEach((existingMenu) => existingMenu.remove());
                        item.appendChild(menu);

                        const closeMenuOnOutsideClick = (event) => {
                            if (!event.target.closest('.card-color-menu') && !event.target.closest('.card-open-btn')) {
                                menu.remove();
                                document.removeEventListener('click', closeMenuOnOutsideClick);
                            }
                        };
                        document.addEventListener('click', closeMenuOnOutsideClick);
                    });
                }
            });

            const persistCardOrder = async () => {
                const orderedIds = Array.from(cardsScreenList.querySelectorAll('.card-item'))
                    .map((item) => Number(item.dataset.articleId));
                const articlesById = new Map((await _dbGetAll()).map((article) => [article.id, article]));
                const reorderedArticles = orderedIds
                    .map((articleId, index) => {
                        const article = articlesById.get(articleId);
                        return article ? { ...article, sortOrder: orderedIds.length - index } : null;
                    })
                    .filter(Boolean);

                try {
                    await _dbPutMany(reorderedArticles);
                    await refreshArticlesList();
                } catch (error) {
                    _reportCloudError('Le nouvel ordre des cartes n’a pas pu être enregistré sur votre compte.', error);
                    renderCardsScreen();
                }
            };

            let activeCardDrag = null;

            cardsScreenList.onpointerdown = (event) => {
                const handle = event.target.closest('.card-drag-btn');
                const item = event.target.closest('.card-item');
                const actionButton = event.target.closest('.card-open-btn, .card-delete-btn, .card-color-menu');
                if (!item || actionButton || event.button !== 0 || activeCardDrag) return;

                const startDrag = () => {
                    if (!activeCardDrag || activeCardDrag.pointerId !== event.pointerId) return;

                    activeCardDrag.started = true;
                    activeCardDrag.longPressTimer = null;
                    activeCardDrag.item.classList.add('is-card-dragging', 'is-long-press-ready');
                    cardsScreenList.setPointerCapture?.(event.pointerId);
                    activeCardDrag.handle.setAttribute('aria-grabbed', 'true');
                    cardsScreenList.classList.add('is-reordering-cards');
                };

                activeCardDrag = {
                    handle: handle || item.querySelector('.card-drag-btn'),
                    item,
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    scrollContainer: cardsScreenList.closest('.screen-content'),
                    moved: false,
                    started: Boolean(handle),
                    longPressTimer: null
                };

                if (handle) {
                    event.preventDefault();
                    event.stopPropagation();
                    startDrag();
                } else {
                    activeCardDrag.longPressTimer = window.setTimeout(startDrag, 450);
                }
            };

            cardsScreenList.onpointermove = (event) => {
                if (!activeCardDrag || event.pointerId !== activeCardDrag.pointerId) return;

                if (!activeCardDrag.started) {
                    const distance = Math.hypot(
                        event.clientX - activeCardDrag.startX,
                        event.clientY - activeCardDrag.startY
                    );
                    if (distance > 8) {
                        clearTimeout(activeCardDrag.longPressTimer);
                        activeCardDrag = null;
                    }
                    return;
                }

                event.preventDefault();
                if (!activeCardDrag.moved && Math.abs(event.clientY - activeCardDrag.startY) < 3) {
                    return;
                }

                activeCardDrag.moved = true;
                activeCardDrag.item.classList.remove('is-long-press-ready');

                const scrollContainer = activeCardDrag.scrollContainer;
                if (scrollContainer) {
                    const scrollRect = scrollContainer.getBoundingClientRect();
                    const edgeSize = 64;
                    if (event.clientY < scrollRect.top + edgeSize) {
                        scrollContainer.scrollTop -= 16;
                    } else if (event.clientY > scrollRect.bottom - edgeSize) {
                        scrollContainer.scrollTop += 16;
                    }
                }

                const otherCards = Array.from(cardsScreenList.querySelectorAll('.card-item'))
                    .filter((card) => card !== activeCardDrag.item);
                const target = otherCards.find((card) => {
                    const rect = card.getBoundingClientRect();
                    return event.clientY < rect.top + rect.height / 2;
                });

                if (target) {
                    target.before(activeCardDrag.item);
                } else if (otherCards.length) {
                    otherCards[otherCards.length - 1].after(activeCardDrag.item);
                }
            };

            const finishCardDrag = async (event) => {
                if (!activeCardDrag || event.pointerId !== activeCardDrag.pointerId) return;

                if (activeCardDrag.longPressTimer) {
                    clearTimeout(activeCardDrag.longPressTimer);
                    activeCardDrag = null;
                    return;
                }

                const { handle, item, moved, started } = activeCardDrag;
                item.classList.remove('is-card-dragging', 'is-long-press-ready');
                handle.setAttribute('aria-grabbed', 'false');
                cardsScreenList.classList.remove('is-reordering-cards');
                cardsScreenList.releasePointerCapture?.(event.pointerId);
                activeCardDrag = null;

                if (started) {
                    suppressCardOpen = true;
                    if (moved) {
                        await persistCardOrder();
                    }
                    window.setTimeout(() => {
                        suppressCardOpen = false;
                    }, 0);
                }
            };

            cardsScreenList.onpointerup = finishCardDrag;
            cardsScreenList.onpointercancel = finishCardDrag;

            cardsScreenList.querySelectorAll('.card-delete-btn').forEach((button) => {
                button.addEventListener('click', async (event) => {
                    event.stopPropagation();
                    const articleId = Number(button.dataset.articleId);
                    if (!confirm(t('deleteCardConfirmation', 'Delete this card?'))) return;
                    try {
                        await _dbDelete(articleId);
                    } catch (error) {
                        _reportCloudError('La carte n’a pas pu être supprimée de votre compte.', error);
                        return;
                    }
                    if (currentArticleId === articleId) {
                        currentArticleId = null;
                        articleSubject.value = '';
                        editor.innerHTML = '';
                        hasUnsavedChanges = false;
                        markAsSaved();
                    }
                    renderCardsScreen();
                });
            });
        });
    }

    bottomTabs.forEach((tab) => {
        tab.addEventListener('click', () => {
            const route = tab.dataset.route;
            setRoute(route);
        });
    });

    if (globalSearchInput) {
        globalSearchInput.addEventListener('input', renderSearchResults);
    }

    document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
        const nextTheme = document.body.classList.contains('dark-mode') ? 'light' : 'dark';
        saveSettings({ theme: nextTheme });
        applySettingsState();
        setRoute('theme');
    });

    if (themeToggleBtn) {
        themeToggleBtn.classList.toggle('is-dark', document.body.classList.contains('dark-mode'));
    }

    function applyDyslexiaMode() {
        const enabled = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
        document.body.classList.toggle('dyslexia-mode', enabled);
        syncDyslexiaControls();
        applySettingsState();
    }

    function refreshUpdatesScreen() {
        const statusValue = document.getElementById('updatesStatusValue');
        const updatesStateText = document.getElementById('updatesStateText');
        if (!statusValue || !updatesStateText) return;

        const status = checkForAppUpdate();
        const isAvailable = status === 'available';
        statusValue.textContent = isAvailable ? t('available', 'Available') : t('upToDate', 'Up to date');
        updatesStateText.textContent = isAvailable
            ? t('updateAvailablePlayStore', 'An update is available in the Play Store.')
            : t('appUpToDate', 'Your application is up to date.');
    }

    dyslexiaToggleBtn?.addEventListener('click', () => {
        const enabled = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
        const nextState = !enabled;
        localStorage.setItem('textplaystore_dyslexia_mode', String(nextState));
        saveSettings({ dyslexia: nextState });
        applyDyslexiaMode();
    });

    applyDyslexiaMode();
    refreshUpdatesScreen();

    function triggerToolbarSearch() {
        const query = (toolbarSearchInput?.value || '').trim();
        if (!query) {
            editor.focus();
            return;
        }

        const lowerQuery = query.toLowerCase();
        const selection = window.getSelection();
        let foundRange = null;

        const walkTextNodes = (node) => {
            if (node.nodeType !== Node.TEXT_NODE) return null;
            const text = node.nodeValue || '';
            const index = text.toLowerCase().indexOf(lowerQuery);
            if (index >= 0) {
                const range = document.createRange();
                range.setStart(node, index);
                range.setEnd(node, index + query.length);
                return range;
            }
            return null;
        };

        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        let currentNode;
        while ((currentNode = walker.nextNode())) {
            const range = walkTextNodes(currentNode);
            if (range) {
                foundRange = range;
                break;
            }
        }

        if (foundRange) {
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(foundRange);
            foundRange.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            editor.focus();
            const statusMessage = document.getElementById('statusMessage');
            if (statusMessage) {
                statusMessage.textContent = `${t('searchResultsFor', 'Search:')} "${query}"`;
                statusMessage.classList.remove('is-error');
            }
            return;
        }

        const fallbackFound = window.find(query, false, false, false, true, false, false);
        if (fallbackFound) {
            editor.focus();
            const statusMessage = document.getElementById('statusMessage');
            if (statusMessage) {
                statusMessage.textContent = `${t('searchResultsFor', 'Search:')} "${query}"`;
                statusMessage.classList.remove('is-error');
            }
            return;
        }

        const statusMessage = document.getElementById('statusMessage');
        if (statusMessage) {
            statusMessage.textContent = `${t('noSearchResultsFor', 'No results for:')} "${query}"`;
            statusMessage.classList.add('is-error');
        }
        editor.focus();
    }

    if (toolbarSearchBtn) {
        toolbarSearchBtn.addEventListener('click', triggerToolbarSearch);
    }

    if (toolbarSearchInput) {
        toolbarSearchInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                triggerToolbarSearch();
            }
        });
    }

    if (toolbarToggleBtn && toolbar) {
        toolbarToggleBtn.addEventListener('click', () => {
            const isCollapsed = toolbar.classList.toggle('collapsed');
            dockToolbarToBottomNav(isCollapsed);
            toolbarToggleBtn.setAttribute('title', isCollapsed ? t('showToolbar', 'Show toolbar') : t('hideToolbar', 'Hide toolbar'));
            toolbarToggleBtn.setAttribute('aria-label', isCollapsed ? t('showToolbar', 'Show toolbar') : t('hideToolbar', 'Hide toolbar'));
        });
    }

    // Sélecteur de format de paragraphe
    formatSelect.addEventListener('change', (e) => {
        const format = e.target.value;
        document.execCommand('formatBlock', false, format);
        editor.focus();
    });

    function saveEditorSelection() {
        const selection = window.getSelection();
        if (!selection || !selection.rangeCount) return;

        const range = selection.getRangeAt(0);
        if (!editor.contains(range.commonAncestorContainer)) return;

        savedEditorSelection = range.cloneRange();
    }

    function restoreEditorSelection() {
        if (!savedEditorSelection) return false;

        const selection = window.getSelection();
        if (!selection) return false;

        selection.removeAllRanges();
        selection.addRange(savedEditorSelection);
        return true;
    }

    function openColorPicker(input) {
        if (!input) return;
        if (typeof input.showPicker === 'function') {
            input.showPicker();
            return;
        }
        input.click();
    }

    function bindColorButton(button, input) {
        if (!button || !input) return;

        button.addEventListener('mousedown', (e) => {
            e.preventDefault();
            saveEditorSelection();
        });

        button.addEventListener('click', (e) => {
            e.preventDefault();
            restoreEditorSelection();
            openColorPicker(input);
        });
    }

    bindColorButton(textColorBtn, textColor);
    bindColorButton(bgColorBtn, bgColor);

    // Couleur du texte
    if (textColor) {
        textColor.addEventListener('change', (e) => {
            restoreEditorSelection();
            editor.focus();
            document.execCommand('foreColor', false, e.target.value);
            const bar = document.getElementById('textColorBar');
            if (bar) bar.style.background = e.target.value;
            saveEditorSelection();
            editor.focus();
        });
    }

    // Couleur de fond
    if (bgColor) {
        bgColor.addEventListener('change', (e) => {
            restoreEditorSelection();
            editor.focus();
            document.execCommand('backColor', false, e.target.value);
            const bar = document.getElementById('bgColorBar');
            if (bar) bar.style.background = e.target.value;
            saveEditorSelection();
            editor.focus();
        });
    }

    // Police de caractères
    const fontFamilySelect = document.getElementById('fontFamilySelect');
    if (fontFamilySelect) {
        fontFamilySelect.addEventListener('change', (e) => {
            if (e.target.value) {
                document.execCommand('fontName', false, e.target.value);
            }
            editor.focus();
        });
    }

    // Taille de police
    const fontSizeSelect = document.getElementById('fontSizeSelect');
    if (fontSizeSelect) {
        fontSizeSelect.addEventListener('change', (e) => {
            document.execCommand('fontSize', false, e.target.value);
            editor.focus();
        });
    }

    function clearInlineFormattingFromSelection() {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;

        const range = selection.getRangeAt(0);
        const commonAncestor = range.commonAncestorContainer;
        const rootNode = commonAncestor.nodeType === Node.ELEMENT_NODE
            ? commonAncestor
            : commonAncestor.parentElement;

        if (!rootNode) return;

        const nodesToProcess = [rootNode, ...rootNode.querySelectorAll('*')];
        nodesToProcess.forEach(node => {
            if (!node || node.nodeType !== Node.ELEMENT_NODE) return;

            const tagName = node.tagName?.toLowerCase();
            if (tagName && ['b','strong','i','em','u','s','strike','font','span','a','sub','sup'].includes(tagName)) {
                const parent = node.parentNode;
                if (parent) {
                    while (node.firstChild) {
                        parent.insertBefore(node.firstChild, node);
                    }
                    parent.removeChild(node);
                }
            }

            ['style', 'class', 'face', 'size', 'color', 'bgcolor'].forEach(attr => {
                node.removeAttribute(attr);
            });
        });
    }

    // Gestion des boutons de la barre d'outils
    document.querySelectorAll('.toolbar-btn[data-command]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const command = btn.dataset.command;
            const value = btn.dataset.value || null;

            if (command === 'removeFormat') {
                clearInlineFormattingFromSelection();
                document.execCommand('removeFormat', false, null);
                document.execCommand('unlink', false, null);
                editor.focus();
                updateToolbarState();
                return;
            }

            document.execCommand(command, false, value);
            updateToolbarState();
            editor.focus();
        });
    });

    // Bouton lien amélioré
    if (linkBtn) {
        linkBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const selection = window.getSelection().toString();
            const url = prompt(t('enterLinkUrl', 'Enter the link URL:'), selection ? '' : 'https://');
            const text = selection || prompt(t('linkText', 'Link text:'));
            
            if (url && text) {
                if (selection) {
                    document.execCommand('createLink', false, url);
                } else {
                    document.execCommand('insertHTML', false, `<a href="${url}">${text}</a>`);
                }
            }
            editor.focus();
        });
    }

    // Bouton supprimer le lien
    if (unlinkBtn) {
        unlinkBtn.addEventListener('click', (e) => {
            e.preventDefault();
            document.execCommand('unlink', false, null);
            editor.focus();
        });
    }

    // Bouton image — ouvre un sélecteur de fichier local
    if (imageBtn) {
        imageBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';

            input.onchange = (ev) => {
                const file = ev.target.files[0];
                if (!file) return;

                const reader = new FileReader();
                reader.onload = () => {
                    const img = document.createElement('img');
                    img.src = reader.result;
                    img.alt = file.name;
                    img.style.maxWidth = '100%';
                    img.style.height = 'auto';

                    editor.focus();
                    const sel = window.getSelection();
                    if (sel && sel.rangeCount) {
                        const range = sel.getRangeAt(0);
                        range.deleteContents();
                        range.insertNode(img);
                        range.setStartAfter(img);
                        range.collapse(true);
                        sel.removeAllRanges();
                        sel.addRange(range);
                    } else {
                        editor.appendChild(img);
                    }
                };
                reader.readAsDataURL(file);
            };

            input.click();
        });
    }

    // Bouton code source
    if (sourceBtn) {
        sourceBtn.addEventListener('click', (e) => {
            e.preventDefault();
            toggleSourceMode();
        });
    }

    // Mettre à jour l'état de la barre d'outils
    editor.addEventListener('mouseup', updateToolbarState);
    editor.addEventListener('keyup', updateToolbarState);
    editor.addEventListener('mouseup', saveEditorSelection);
    editor.addEventListener('keyup', saveEditorSelection);
    editor.addEventListener('focus', saveEditorSelection);

    // Bouton Enregistrer sous : export .txt / .docx sur le PC
    if (saveAsBtn) {
        saveAsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            publishArticle();
        });
    }
    window.publishArticle = publishArticle;

    // Bouton Ajouter : crée une nouvelle carte dans l’éditeur courant
    if (addBtn) {
        addBtn.addEventListener('click', async () => {
            if (isAddButtonLocked) return;
            isAddButtonLocked = true;

            try {
                const subject = articleSubject.value.trim();
                if (!subject) {
                    window.alert(t('subjectRequired', 'Please enter a subject before adding the article.'));
                    return;
                }
                const saved = await saveArticleToList(subject, editor.innerHTML, { forceNew: true });
                if (saved) {
                    markAsSaved();
                    showStatus(`✓ ${t('cardSaved', 'Card saved')}`, 'success');
                }
            } finally {
                setTimeout(() => { isAddButtonLocked = false; }, 250);
            }
        });
    }

    // Bouton Importer
    if (loadBtn) {
        loadBtn.addEventListener('click', () => {
            const input = document.createElement('input');
            input.type = 'file';
            // Formats proposés :
            // - .docx (Word moderne) via mammoth.js
            // - .odt  (OpenOffice/LibreOffice) via JSZip + parsing XML
            // - .html / .htm (exports HTML)
            // - .txt, .md (texte brut / Markdown)
            input.accept = '.html,.htm,.txt,.md,.docx,.odt';

        input.onchange = (e) => {
            const file = e.target.files[0];
            if (!file) return;

            const ext = file.name.split('.').pop().toLowerCase();

            // Nom du fichier comme sujet par défaut
            const defaultSubject = file.name.replace(/\.[^.]+$/, '');

            const applyContent = (html) => {
                editor.innerHTML = html || '<p></p>';
                updateWordCounter();
                if (!articleSubject.value.trim()) {
                    articleSubject.value = defaultSubject;
                }
                hasUnsavedChanges = true;
                markAsModified();
                editor.focus();
            };

            // Fichier Word .docx → priorité à mammoth.js, puis fallback JSZip
            if (ext === 'docx') {
                const reader = new FileReader();

                reader.onload = (event) => {
                    const arrayBuffer = event.target.result;

                    const tryJsZipFallback = () => {
                        if (typeof JSZip === 'undefined') {
                            return Promise.resolve(false);
                        }
                        return JSZip.loadAsync(arrayBuffer)
                            .then(zip => {
                                // Cas html-docx-js : HTML embarqué dans word/afchunk.mht
                                const afchunk = zip.file('word/afchunk.mht');
                                if (afchunk) {
                                    return afchunk.async('string').then(mht => {
                                        const html = extractHtmlFromMht(mht);
                                        if (html && html.trim()) {
                                            applyContent(html);
                                            return true;
                                        }
                                        return false;
                                    });
                                }

                                // Cas html-docx-js : HTML embarqué dans un fichier .html du dossier word/
                                const htmlEntries = zip.file(/word\/.*\.html$/i);
                                if (htmlEntries && htmlEntries.length > 0) {
                                    return htmlEntries[0].async('string').then(html => {
                                        applyContent(html);
                                        return true;
                                    });
                                }

                                // Fallback générique : on essaie de lire word/document.xml
                                const docFile = zip.file('word/document.xml');
                                if (!docFile) return false;
                                return docFile.async('string').then(xml => {
                                    // Extraction très simple du texte des balises <w:t>
                                    try {
                                        const matches = xml.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [];
                                        const paragraphs = matches
                                            .map(m => m.replace(/<\/?w:t[^>]*>/g, ''))
                                            .map(t => t.replace(/\s+/g, ' ').trim())
                                            .filter(t => t.length > 0);

                                        if (!paragraphs.length) return false;

                                        const safe = paragraphs
                                            .map(p => p
                                                .replace(/&/g, '&amp;')
                                                .replace(/</g, '&lt;')
                                                .replace(/>/g, '&gt;'))
                                            .map(p => `<p>${p}</p>`)
                                            .join('\n');
                                        applyContent(safe);
                                        return true;
                                    } catch (e) {
                                        console.error('Erreur parsing XML .docx', e);
                                        return false;
                                    }
                                });
                            })
                            .catch(err => {
                                console.error('Erreur import .docx (JSZip)', err);
                                return false;
                            });
                    };

                    const finishWithError = () => {
                        alert(t('wordFileReadError', 'Unable to read this Word file (.docx).'));
                    };

                    if (typeof mammoth === 'undefined') {
                        // Pas de mammoth : on tente directement le fallback JSZip
                        tryJsZipFallback().then(ok => { if (!ok) finishWithError(); });
                        return;
                    }

                    // Tentative avec mammoth (cas des vrais .docx issus de Word)
                    mammoth.convertToHtml({ arrayBuffer })
                        .then(result => {
                            const html = (result && result.value) ? result.value.trim() : '';
                            if (html) {
                                applyContent(html);
                                return true;
                            }
                            return false;
                        })
                        .catch(err => {
                            console.error('Erreur import .docx (mammoth)', err);
                            return false;
                        })
                        .then(ok => ok ? true : tryJsZipFallback())
                        .then(okFinal => { if (!okFinal) finishWithError(); });
                };

                reader.readAsArrayBuffer(file);
                return;
            }

            // Fichier OpenDocument .odt → JSZip + parsing du XML content.xml
            if (ext === 'odt') {
                if (typeof JSZip === 'undefined') {
                    alert(t('odtImportUnavailable', 'OpenOffice/LibreOffice (.odt) import unavailable: the JSZip library is not loaded.\nCheck that you are connected to the internet.'));
                    return;
                }
                const reader = new FileReader();
                reader.onload = (event) => {
                    JSZip.loadAsync(event.target.result)
                        .then(zip => zip.file('content.xml').async('string'))
                        .then(xmlString => {
                            const html = convertOdtXmlToHtml(xmlString);
                            applyContent(html);
                        })
                        .catch((err) => {
                            console.error('Erreur import .odt', err);
                            alert(t('odtReadError', 'Unable to read this .odt file. Try saving it as .docx or .txt.'));
                        });
                };
                reader.readAsArrayBuffer(file);
                return;
            }

            // Tous les autres formats → lecture texte
            const reader = new FileReader();
            reader.onload = (event) => {
                const content = event.target.result;
                let html = '';

                if (ext === 'html' || ext === 'htm') {
                    const subjectMatch = content.match(/<!-- Objet: (.+?) -->/);
                    if (subjectMatch) {
                        articleSubject.value = subjectMatch[1];
                        html = content.replace(/<!-- .+? -->\n*/g, '').trim();
                    } else {
                        html = content;
                    }
                } else if (ext === 'md') {
                    html = content
                        .replace(/^### (.+)$/gm, '<h3>$1</h3>')
                        .replace(/^## (.+)$/gm, '<h2>$1</h2>')
                        .replace(/^# (.+)$/gm, '<h1>$1</h1>')
                        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
                        .replace(/\*(.+?)\*/g, '<em>$1</em>')
                        .replace(/^- (.+)$/gm, '<li>$1</li>')
                        .replace(/(<li>.*<\/li>)/gs, '<ul>$1</ul>')
                        .replace(/\n{2,}/g, '</p><p>')
                        .replace(/^(?!<[hHuUpP])(.+)$/gm, '<p>$1</p>');
                } else {
                    const escaped = content
                        .replace(/&/g, '&amp;')
                        .replace(/</g, '&lt;')
                        .replace(/>/g, '&gt;');
                    html = escaped
                        .split(/\n{2,}/)
                        .map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`)
                        .join('');
                }

                applyContent(html);
            };
            reader.readAsText(file);
        };

            input.click();
        });
    }

    // Raccourcis clavier
    editor.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey) {
            switch(e.key.toLowerCase()) {
                case 'b':
                    e.preventDefault();
                    document.execCommand('bold');
                    updateToolbarState();
                    break;
                case 'i':
                    e.preventDefault();
                    document.execCommand('italic');
                    updateToolbarState();
                    break;
                case 'u':
                    e.preventDefault();
                    document.execCommand('underline');
                    updateToolbarState();
                    break;
                case 'z':
                    e.preventDefault();
                    document.execCommand('undo');
                    break;
                case 'y':
                    e.preventDefault();
                    document.execCommand('redo');
                    break;
            }
        }
    });

    // Avertir avant de quitter si des modifications ne sont pas enregistrées
    window.addEventListener('beforeunload', (e) => {
        if (hasUnsavedChanges) {
            e.preventDefault();
            e.returnValue = t('unsavedChangesLeave', 'You have unsaved changes. Do you really want to leave?');
            return e.returnValue;
        }
    });

    // Toggle YouTube player
    if (youtubeToggle) {
        const scPlayer = document.getElementById('scPlayer');
        youtubeToggle.addEventListener('click', () => {
            scPlayer.classList.toggle('minimized');
            youtubeToggle.textContent = scPlayer.classList.contains('minimized') ? '+' : '−';
        });
    }

    function updateWordCounter() {
        const wordsEl = document.getElementById('statWords');
        const charsEl = document.getElementById('statChars');
        if (!wordsEl || !charsEl || !editor) return;

        const text = (editor.innerText || editor.textContent || '').trim();
        const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
        const chars = text.length;

        wordsEl.textContent = `${words} ${words <= 1 ? t('wordsLabel', 'word') : t('wordsPluralLabel', 'words')}`;
        charsEl.textContent = `${chars} ${chars <= 1 ? t('charsLabel', 'character') : t('charsPluralLabel', 'characters')}`;
    }

    /**
     * Marque l'article comme modifié
     */
    function markAsModified() {
        // indicateur visuel désactivé
    }

    /**
     * Marque l'article comme sauvegardé
     */
    function markAsSaved() {
        hasUnsavedChanges = false;
    }

    /**
     * Met à jour les visuels des boutons de thème et d'accessibilité
     */
    function updateDarkModeIcons() {
        const isDarkMode = document.body.classList.contains('dark-mode');
        const themeToggleBtn = document.getElementById('themeToggleBtn');
        const dyslexiaToggleBtn = document.getElementById('dyslexiaToggleBtn');

        if (themeToggleBtn) {
            themeToggleBtn.classList.toggle('is-dark', isDarkMode);
            themeToggleBtn.setAttribute('aria-pressed', String(isDarkMode));
            themeToggleBtn.setAttribute('aria-label', isDarkMode ? t('toggleLightMode', 'Switch to light mode') : t('toggleDarkMode', 'Switch to dark mode'));
        }

        if (dyslexiaToggleBtn) {
            const enabled = localStorage.getItem('textplaystore_dyslexia_mode') === 'true';
            dyslexiaToggleBtn.setAttribute('aria-pressed', String(enabled));
            dyslexiaToggleBtn.setAttribute('aria-label', enabled ? 'Désactiver le mode dyslexie' : 'Activer le mode dyslexie');
        }
    }

    /**
     * Bascule entre le mode clair et le mode nuit
     */
    function toggleDarkMode() {
        const body = document.body;
        const isDarkMode = body.classList.toggle('dark-mode');
        body.classList.toggle('light-mode', !isDarkMode);
        updateDarkModeIcons();
        localStorage.setItem('scribouillart_dark_mode', isDarkMode ? 'true' : 'false');
    }

    /**
     * Charge la préférence du mode nuit
     */
    function loadDarkModePreference() {
        const isDarkMode = localStorage.getItem('scribouillart_dark_mode') === 'true';

        document.body.classList.toggle('dark-mode', isDarkMode);
        document.body.classList.toggle('light-mode', !isDarkMode);

        updateDarkModeIcons();
    }

    /**
     * Met à jour l'état actif des boutons de la barre d'outils
     */
    function updateToolbarState() {
        document.querySelectorAll('.toolbar-btn[data-command]').forEach(btn => {
            const command = btn.dataset.command;
            if (document.queryCommandState(command)) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });

        const parentElement = window.getSelection().anchorNode?.parentElement;
        if (parentElement) {
            const tagName = parentElement.tagName?.toLowerCase();
            if (formatSelect.querySelector(`option[value="${tagName}"]`)) {
                formatSelect.value = tagName;
            }
        }
    }

    /**
     * Bascule entre le mode visuel et le mode code source
     */
    function toggleSourceMode() {
        isSourceMode = !isSourceMode;
        
        if (isSourceMode) {
            const html = editor.innerHTML;
            editor.contentEditable = 'false';
            editor.style.fontFamily = 'monospace';
            editor.style.whiteSpace = 'pre-wrap';
            editor.textContent = formatHTMLForDisplay(html);
            sourceBtn.classList.add('active');
        } else {
            const html = editor.textContent;
            editor.innerHTML = html;
            updateWordCounter();
            editor.contentEditable = 'true';
            editor.style.fontFamily = 'Georgia, "Times New Roman", serif';
            editor.style.whiteSpace = 'normal';
            sourceBtn.classList.remove('active');
        }
        editor.focus();
    }

    /**
     * Formate le HTML pour l'affichage dans le mode source
     */
    function formatHTMLForDisplay(html) {
        return html
            .replace(/></g, '>\n<')
            .split('\n')
            .map(line => line.trim())
            .filter(line => line)
            .join('\n');
    }

    function publishArticle() {
        const subject = articleSubject.value.trim();
        const exportSubject = subject || t('untitledDocument', 'Document');
        const plainText = editor.innerText;

        downloadTextFile(exportSubject, plainText);
    }

    async function saveExportToDevice(blob, filename, mimeType) {
        const capacitor = window.Capacitor;
        const isNativeMobile = !!(capacitor && capacitor.isNativePlatform && capacitor.isNativePlatform());

        if (!isNativeMobile) {
            try {
                const objectUrl = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = objectUrl;
                link.download = filename;
                link.style.display = 'none';
                document.body.appendChild(link);
                link.click();
                link.remove();
                window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
                showStatus(t('fileDownloadedToDownloads', 'File downloaded to Downloads'), 'success');
                return true;
            } catch (error) {
                console.warn('Téléchargement du fichier impossible', error);
                showStatus(t('fileDownloadError', 'Error: {message}').replace('{message}', error.message || ''), 'error');
                return false;
            }
        }

        const filesystem = capacitor && (capacitor.Plugins?.Filesystem || capacitor.Filesystem);
        if (!filesystem) {
            showStatus('Le système de fichiers mobile n’est pas disponible.', 'error');
            return false;
        }

        try {
            const isTextMime = !mimeType || mimeType.startsWith('text/');
            const data = isTextMime ? await blob.text() : await blobToBase64(blob);

            const result = await filesystem.writeFile({
                path: filename,
                data,
                directory: 'DOCUMENTS',
                ...(isTextMime ? { encoding: 'utf8' } : {})
            });

            showStatus(`✓ Fichier enregistré : ${result?.uri || filename}`, 'success');
            return true;
        } catch (error) {
            console.warn('Écriture native mobile impossible', error);
            showStatus('Export mobile : l’écriture du fichier a échoué.', 'error');
            return false;
        }
    }

    function blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    /**
     * Télécharge le contenu en texte brut (.txt) — sans balises
     */
    async function downloadTextFile(subject, plainText) {
        const timestamp = new Date().toISOString().slice(0, 10);
        const cleanSubject = subject
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .substring(0, 50);
        const filename = `${cleanSubject}-${timestamp}.txt`;
        const blob = new Blob([plainText], { type: 'text/plain;charset=utf-8' });

        const saved = await saveExportToDevice(blob, filename, 'text/plain;charset=utf-8');
        if (!saved) {
            showStatus('L’export n’a pas pu être finalisé.', 'error');
        }
    }

    /**
     * Télécharge le contenu en vrai fichier .docx — icône Word immédiate, zéro alerte
     */
    async function downloadWordFile(subject, htmlContent) {
        if (typeof htmlDocx === 'undefined') {
            showStatus(t('exportWordUnavailable', 'Word export is unavailable offline.'), 'error');
            return;
        }

        const timestamp = new Date().toISOString().slice(0, 10);
        const cleanSubject = subject
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .substring(0, 50);
        const filename = `${cleanSubject}-${timestamp}.docx`;

        const fullHtml = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><style>
  body{font-family:Calibri,Arial,sans-serif;font-size:12pt;line-height:1.6;}
  h1{font-size:22pt;font-weight:bold;margin-top:24pt;}
  h2{font-size:16pt;font-weight:bold;margin-top:18pt;}
  h3{font-size:13pt;font-weight:bold;margin-top:14pt;}
  p{margin:4pt 0 8pt;} blockquote{margin-left:30pt;padding-left:10pt;color:#555;}
  ul,ol{margin-left:18pt;} strong,b{font-weight:bold;} em,i{font-style:italic;}
  u{text-decoration:underline;} a{color:#0563C1;}
</style></head><body>${htmlContent}</body></html>`;

        const blob = htmlDocx.asBlob(fullHtml);
        const saved = await saveExportToDevice(blob, filename, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        if (!saved) {
            showStatus('L’export Word n’a pas pu être finalisé.', 'error');
        }
    }

    /**
     * Crée un nouvel article vierge
     */
    async function createNewArticle() {
        if (hasUnsavedChanges && !confirm(t('createNewArticlePrompt', 'Do you want to create a new article? Unsaved changes will be lost.'))) {
            return;
        }
        
        currentArticleId = null;
        articleSubject.value = '';
        editor.innerHTML = '<p>Hello !</p>';
        updateWordCounter();
        hasUnsavedChanges = false;
        markAsSaved();
        await refreshArticlesList();
        showStatus(`✓ ${t('articleSavedStatus', 'New article created!')}`, 'success');
    }

    /**
     * Enregistre l'article dans le compte Supabase.
     * Retourne true uniquement si le serveur a confirmé l'enregistrement.
     */
    async function saveArticleToList(subject, content, options = {}) {
        const forceNew = options.forceNew === true;
        const id = (!forceNew && currentArticleId) ? currentArticleId : Date.now();
        const articles = await _dbGetAll();
        const existingArticle = articles.find(article => article.id === id);

        const article = {
            id: id,
            subject: subject,
            content: content,
            preview: getTextPreview(content),
            color: existingArticle?.color ?? '',
            sortOrder: existingArticle?.sortOrder ?? ((articles[0]?.sortOrder ?? 0) + 1)
        };

        try {
            await _dbPut(article);
        } catch (error) {
            if (options.silent) {
                console.error('Enregistrement automatique impossible', error);
            } else {
                _reportCloudError('La carte n’a pas pu être enregistrée sur votre compte.', error);
            }
            return false;
        }

        currentArticleId = article.id;
        await refreshArticlesList();
        return true;
    }

    let autoSaveTimer = null;

    // Sauvegarde automatique : uniquement pour une carte déjà enregistrée sur le compte.
    function scheduleAutoSave() {
        if (!getSettings().autoSave || !currentArticleId) return;

        clearTimeout(autoSaveTimer);
        autoSaveTimer = setTimeout(async () => {
            const subject = articleSubject.value.trim();
            const content = editor.innerHTML;
            if (!subject || !currentArticleId) return;

            const saved = await saveArticleToList(subject, content, { silent: true });
            if (saved && editor.innerHTML === content && articleSubject.value.trim() === subject) {
                hasUnsavedChanges = false;
                markAsSaved();
            }
        }, 1500);
    }

    function hexToRgba(hex, alpha = 1) {
        const sanitized = (hex || '#2f8b8d').replace('#', '').trim();
        if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(sanitized)) {
            return `rgba(47, 139, 141, ${alpha})`;
        }

        const fullHex = sanitized.length === 3
            ? sanitized.split('').map(char => char + char).join('')
            : sanitized;

        const num = parseInt(fullHex, 16);
        const red = (num >> 16) & 255;
        const green = (num >> 8) & 255;
        const blue = num & 255;

        return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
    }

    async function moveArticleToIndex(articleId, targetIndex) {
        const articles = await _dbGetAll();
        const currentIndex = articles.findIndex(article => article.id === articleId);

        if (currentIndex === -1) {
            return;
        }

        const reorderedArticles = [...articles];
        const [movedArticle] = reorderedArticles.splice(currentIndex, 1);
        const boundedIndex = Math.max(0, Math.min(targetIndex, reorderedArticles.length));
        reorderedArticles.splice(boundedIndex, 0, movedArticle);

        const persistedArticles = reorderedArticles.map((article, index) => ({
            ...article,
            sortOrder: reorderedArticles.length - index
        }));

        try {
            await _dbPutMany(persistedArticles);
        } catch (error) {
            _reportCloudError('Le nouvel ordre des cartes n’a pas pu être enregistré sur votre compte.', error);
        }
        await refreshArticlesList();
    }

    function setupArticleMoveButtons() {
        articlesList.querySelectorAll('.article-card-move-up, .article-card-move-down').forEach(btn => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const articleId = parseInt(btn.dataset.id, 10);
                const direction = btn.classList.contains('article-card-move-up') ? -1 : 1;
                const articles = await _dbGetAll();
                const currentIndex = articles.findIndex(article => article.id === articleId);
                if (currentIndex === -1) return;

                const targetIndex = currentIndex + direction;
                if (targetIndex < 0 || targetIndex >= articles.length) return;

                await moveArticleToIndex(articleId, targetIndex);
            });
        });
    }

    /**
     * Extrait un aperçu textuel
     */
    function getTextPreview(html) {
        const temp = document.createElement('div');
        temp.innerHTML = html;
        const text = temp.textContent || temp.innerText || '';
        return text.substring(0, 100);
    }

    /**
     * Rafraîchit l'affichage de la liste (IndexedDB)
     */
    async function refreshArticlesList() {
        if (!articlesList) return;

        const articles = await _dbGetAll();
        
        if (articles.length === 0) {
            articlesList.innerHTML = `<div class="no-articles">${t('noSavedArticles', 'No saved articles')}</div>`;
            return;
        }

        articlesList.innerHTML = articles.map((article, index) => {
            const cardColor = article.color || '#2f8b8d';
            const cardStyle = article.color
                ? `--card-color: ${cardColor}; background: linear-gradient(90deg, ${hexToRgba(cardColor, 0.22)} 0%, var(--editor-bg-tertiary) 38%);`
                : `--card-color: transparent; background: var(--editor-bg-tertiary);`;

            const subject = escapeHtml(article.subject || t('untitled', 'Untitled'));
            const preview = escapeHtml(article.preview || 'Sans contenu');

            return `
                <div class="article-card-item ${article.id === currentArticleId ? 'active' : ''} ${article.color ? 'has-color' : ''}" data-id="${article.id}" style="${cardStyle}">
                    <div class="article-card-subject">${subject}</div>
                    <div class="article-card-preview">${preview}</div>
                    <div class="article-card-footer">
                        <span class="article-card-date">${article.date}</span>
                        <div class="article-card-actions">
                            <button class="article-card-color" data-id="${article.id}" onclick="event.stopPropagation()" title="${t('chooseColor', 'Choose color')}" aria-label="${t('chooseColor', 'Choose color')}">
                                <span class="article-card-color-dot" style="background:${cardColor};"></span>
                            </button>
                            <button class="article-card-move-up" data-id="${article.id}" data-index="${index}" onclick="event.stopPropagation()" title="${t('moveUp', 'Move up')}" aria-label="${t('moveUp', 'Move up')}" ${index === 0 ? 'disabled' : ''}>
                                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
                            </button>
                            <button class="article-card-move-down" data-id="${article.id}" data-index="${index}" onclick="event.stopPropagation()" title="${t('moveDown', 'Move down')}" aria-label="${t('moveDown', 'Move down')}" ${index === articles.length - 1 ? 'disabled' : ''}>
                                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>
                            </button>
                            <button class="article-card-delete" data-id="${article.id}" onclick="event.stopPropagation()" title="${t('deleteArticleConfirmation', 'Delete this article?')}" aria-label="${t('deleteArticleConfirmation', 'Delete this article?')}">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
                            </button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');
        
        articlesList.querySelectorAll('.article-card-item').forEach(card => {
            card.addEventListener('click', async () => {
                const id = parseInt(card.dataset.id);
                document.querySelector('.sidebar')?.classList.remove('open');
                await loadArticleFromList(id);
                document.querySelector('[data-nav="home"]')?.classList.add('active');
                document.querySelectorAll('.bottom-tab').forEach((btn) => {
                    if (btn.dataset.nav !== 'home') btn.classList.remove('active');
                });
            });
        });

        articlesList.querySelectorAll('.article-card-delete').forEach(btn => {
            btn.addEventListener('click', async () => {
                const id = parseInt(btn.dataset.id);
                await deleteArticleFromList(id);
            });
        });

        applyCardSearchFilter();

        articlesList.querySelectorAll('.article-card-color').forEach(btn => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const articleId = parseInt(btn.dataset.id, 10);
                const articles = await _dbGetAll();
                const article = articles.find(item => item.id === articleId);
                if (!article) return;

                const picker = document.createElement('input');
                picker.type = 'color';
                picker.value = article.color || '#2f8b8d';
                picker.style.position = 'fixed';
                picker.style.opacity = '0';
                picker.style.pointerEvents = 'none';
                document.body.appendChild(picker);
                picker.click();

                picker.onchange = async () => {
                    const updatedArticles = await _dbGetAll();
                    const currentArticle = updatedArticles.find(item => item.id === articleId);
                    if (!currentArticle) return;

                    currentArticle.color = picker.value;
                    try {
                        await _dbPut(currentArticle);
                    } catch (error) {
                        _reportCloudError('La couleur n’a pas pu être enregistrée sur votre compte.', error);
                    }
                    await refreshArticlesList();
                };

                picker.onblur = () => picker.remove();
            });
        });

        setupArticleMoveButtons();
    }

    /**
     * Charge un article depuis la liste
     */
    async function loadArticleFromList(id) {
        if (hasUnsavedChanges && !confirm(t('loadArticleConfirmation', 'Load this article? Unsaved changes will be lost.'))) {
            return;
        }
        
        const articles = await _dbGetAll();
        const article = articles.find(a => a.id === id);
        
        if (article) {
            articleSubject.value = article.subject;
            editor.innerHTML = article.content;
            updateWordCounter();
            currentArticleId = article.id;
            
            hasUnsavedChanges = false;
            markAsSaved();
            await refreshArticlesList();
            showStatus(`✓ Article "${article.subject}" chargé !`, 'success');
        }
    }

    /**
     * Supprime un article de la liste (compte Supabase)
     */
    async function deleteArticleFromList(id) {
        if (!confirm(t('deleteArticleConfirmation', 'Are you sure you want to delete this article?'))) {
            return;
        }

        try {
            await _dbDelete(id);
        } catch (error) {
            _reportCloudError('La carte n’a pas pu être supprimée de votre compte.', error);
            return;
        }

        if (currentArticleId === id) {
            currentArticleId = null;
        }

        await refreshArticlesList();
        showStatus('✓ Article supprimé !', 'success');
    }

    /**
     * Échappe le HTML
     */
    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    /**
     * Affiche un message de statut (stub — notifications désactivées)
     */
    function showStatus(message, type) {
        // Notifications désactivées
    }
}



