(function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  window.addEventListener('load', async () => {
    try {
            const registration = await navigator.serviceWorker.register('./service-worker.js', { scope: './' });
            setupUpdateButton(registration);

            if (isStandaloneMode()) {
                registration.update().catch(function() {});

                window.addEventListener('focus', function() {
                    registration.update().catch(function() {});
                });

                document.addEventListener('visibilitychange', function() {
                    if (document.visibilityState === 'visible') {
                        registration.update().catch(function() {});
                    }
                });
            }
    } catch (err) {
      // Silently ignore to avoid breaking the app
    }
  });
})();

function isStandaloneMode() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function getInstallInstructions() {
    var ua = navigator.userAgent || '';
    var userAgent = ua.toLowerCase();

    if (userAgent.includes('edg')) {
        return 'Sur Edge : menu ⋮ → « Installer l\'application ». Le bouton va aussi proposer l\'installation si le navigateur le permet.';
    }

    if (userAgent.includes('brave')) {
        return 'Sur Brave : menu ⋮ → « Installer l\'application » ou « Applications ». Si tu ne vois pas l\'option, vérifie que le site est bien ouvert en HTTPS.';
    }

    if (userAgent.includes('chrome') || userAgent.includes('crios')) {
        return 'Sur Chrome : menu ⋮ → « Installer l\'application ». Si l\'option n\'apparaît pas, ouvre le site en https et réessaie dans quelques secondes.';
    }

    if (/iphone|ipad|ipod/.test(userAgent)) {
        return 'Sur iPhone/iPad : touche Partager → « Ajouter à l\'écran d\'accueil ». Cela fonctionne uniquement dans Safari.';
    }

    if (userAgent.includes('safari') && !userAgent.includes('chrome') && !userAgent.includes('android')) {
        return 'Sur Safari : touche Partager → « Ajouter à l\'écran d\'accueil ». Ce navigateur n\'active pas le prompt PWA automatique.';
    }

    if (userAgent.includes('firefox')) {
        return 'Firefox ne supporte pas bien l\'installation PWA automatique. Ouvre le site dans Chrome, Edge ou Brave pour installer l\'application.';
    }

    return 'Ce navigateur ne prend pas en charge l\'installation automatique de l\'application. Ouvre le site dans Chrome, Edge ou Brave et utilise le menu du navigateur.';
}

function canUseNativeInstallPrompt() {
    return 'BeforeInstallPromptEvent' in window || 'beforeinstallprompt' in window;
}

function setupUpdateButton(registration) {
    var updateBtn = document.getElementById('updateAppBtn');
    if (!updateBtn) return;

    var updateReady = false;

    function renderUpdateButton() {
        updateBtn.hidden = !updateReady;
        updateBtn.classList.toggle('has-update', updateReady);
        updateBtn.setAttribute('aria-label', updateReady ? 'Mise à jour disponible' : 'Mettre l\'application à jour');
    }

    function markUpdateAvailable() {
        updateReady = true;
        renderUpdateButton();
    }

    function clearUpdateAvailable() {
        updateReady = false;
        renderUpdateButton();
    }

    navigator.serviceWorker.addEventListener('controllerchange', function() {
        clearUpdateAvailable();
        window.location.reload();
    });

    function bindInstallingWorker(worker) {
        if (!worker) return;

        worker.addEventListener('statechange', function() {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                markUpdateAvailable();
            }
        });
    }

    if (registration.waiting) {
        markUpdateAvailable();
    } else {
        clearUpdateAvailable();
    }

    if (registration.installing) {
        bindInstallingWorker(registration.installing);
    }

    registration.addEventListener('updatefound', function() {
        bindInstallingWorker(registration.installing);
    });

    updateBtn.addEventListener('click', function() {
        if (!isStandaloneMode()) return;

        const shouldApplyUpdate = window.confirm('Une mise à jour est disponible. Voulez-vous l’appliquer maintenant ?');
        if (!shouldApplyUpdate) return;

        clearUpdateAvailable();

        if (registration.waiting) {
            registration.waiting.postMessage({ type: 'SKIP_WAITING' });
            return;
        }

        window.location.reload();
    });

    renderUpdateButton();
}

// ─── Écran d'accueil ───
(function() {
    var overlay = document.getElementById('welcomeOverlay');
    if (!overlay) return;

    var deferredPrompt = null;
    var installNote = getInstallInstructions();

    function setWelcomeNote(message, isInfo) {
        var note = document.getElementById('welcomeNote');
        if (!note) return;

        if (!message) {
            note.textContent = '';
            note.classList.remove('is-install-info');
            note.style.display = 'none';
            return;
        }

        note.textContent = message;
        note.style.display = 'block';
        note.classList.toggle('is-install-info', !!isInfo);
    }

    window.addEventListener('beforeinstallprompt', function(e) {
        e.preventDefault();
        deferredPrompt = e;
        setWelcomeNote('Le navigateur a détecté l\'installation. Clique pour lancer le téléchargement de l\'application.', false);
    });

    if (!canUseNativeInstallPrompt()) {
        setWelcomeNote(installNote, true);
    }

    window.addEventListener('appinstalled', function() {
        setWelcomeNote('Application installée avec succès.', false);
        closeOverlay();
    });

    // Masquer immédiatement si l'app est installée en mode standalone
    var isStandaloneLoad = isStandaloneMode();
    if (isStandaloneLoad) {
        overlay.style.display = 'none';
    }

    function closeOverlay() {
        overlay.classList.add('welcome-out');
        setTimeout(function() { overlay.style.display = 'none'; overlay.classList.remove('welcome-out'); }, 400);
    }

    document.getElementById('welcomeUse').addEventListener('click', closeOverlay);

    document.getElementById('welcomeInstall').addEventListener('click', function() {
        var note = document.getElementById('welcomeNote');
        if (deferredPrompt) {
            deferredPrompt.prompt();
            deferredPrompt.userChoice.then(function(result) {
                if (result.outcome === 'accepted') {
                    closeOverlay();
                } else {
                    setWelcomeNote('L\'installation a été refusée. Tu peux la relancer depuis le menu du navigateur.', true);
                }
                deferredPrompt = null;
            });
        } else {
            setWelcomeNote(installNote, true);
        }
    });
})();
