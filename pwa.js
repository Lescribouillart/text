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

function setupUpdateButton(registration) {
    var updateBtn = document.getElementById('updateAppBtn');
    if (!updateBtn) return;

    var updateReady = false;

    function renderUpdateButton() {
        if (!isStandaloneMode()) {
            updateBtn.hidden = true;
            updateBtn.classList.remove('has-update');
            return;
        }

        updateBtn.hidden = false;
        updateBtn.classList.toggle('has-update', updateReady);
        updateBtn.setAttribute('aria-label', updateReady ? 'Mise à jour disponible' : 'Mettre l\'application à jour');
    }

    function markUpdateAvailable() {
        if (!isStandaloneMode()) return;
        updateReady = true;
        renderUpdateButton();
    }

    function clearUpdateAvailable() {
        updateReady = false;
        renderUpdateButton();
    }

    function bindInstallingWorker(worker) {
        if (!worker) return;

        worker.addEventListener('statechange', function() {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                markUpdateAvailable();
            }
        });
    }

    if (!isStandaloneMode()) {
        renderUpdateButton();
        return;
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

    navigator.serviceWorker.addEventListener('controllerchange', function() {
        if (!updateReady) return;
        clearUpdateAvailable();
        window.location.reload();
    });

    updateBtn.addEventListener('click', function() {
        if (!isStandaloneMode()) return;

        const shouldApplyUpdate = window.confirm('Une mise à jour est disponible. Voulez-vous l’appliquer maintenant ?');
        if (!shouldApplyUpdate) return;

        if (registration.waiting) {
            clearUpdateAvailable();
            registration.waiting.postMessage({ type: 'SKIP_WAITING' });
            return;
        }

        clearUpdateAvailable();
        window.location.reload();
    });

    renderUpdateButton();
}

// ─── Écran d'accueil ───
(function() {
    var overlay = document.getElementById('welcomeOverlay');
    if (!overlay) return;

    var deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', function(e) {
        e.preventDefault();
        deferredPrompt = e;
    });

    // Bouton retour au menu : toujours actif sauf en mode standalone (app installée)
    var homeBtn = document.getElementById('homeBtn');
    if (homeBtn) {
        var isStandalone = isStandaloneMode();
        if (isStandalone) {
            homeBtn.style.display = 'none';
        } else {
            homeBtn.addEventListener('click', function() {
                overlay.classList.remove('welcome-out');
                overlay.classList.add('welcome-in');
                overlay.style.display = 'flex';
            });
        }
    }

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
                }
                deferredPrompt = null;
            });
        } else {
            note.textContent = 'Sur Chrome : Menu ⋮ → « Installer l\'application ». Sur iOS : Partager → Sur l\'écran d\'accueil.';
        }
    });
})();
