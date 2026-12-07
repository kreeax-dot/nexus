// Le service worker — le bout de code qui reçoit les notifications quand
// Growth est fermée. iOS ne l'exécute que si l'application a été ajoutée à
// l'écran d'accueil ; dans Safari, rien de tout ceci n'existe.
//
// Il ne met RIEN en cache, et c'est volontaire. Un service worker qui sert
// une vieille version depuis son cache est la première cause de « j'ai
// corrigé le bug mais il est toujours là » : Growth se recharge depuis le
// réseau comme n'importe quel site, et ce fichier ne sert qu'aux
// notifications.

self.addEventListener("install", (e) => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const titre = data.titre || "Growth";
  const corps = data.corps || "";
  event.waitUntil(self.registration.showNotification(titre, {
    body: corps,
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    // Un identifiant par créneau : si deux rappels du matin partaient, le
    // second remplace le premier au lieu d'empiler deux notifications
    // identiques.
    tag: data.tag || "growth",
    renotify: true,
    data: { url: data.url || "/" },
  }));
});

// Tapoter la notification ouvre Growth — et si elle est déjà ouverte en
// arrière-plan, on la ramène au premier plan plutôt que d'en ouvrir une
// seconde copie.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const cible = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil((async () => {
    const fenetres = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const f of fenetres) {
      if ("focus" in f) { await f.focus(); return; }
    }
    if (self.clients.openWindow) await self.clients.openWindow(cible);
  })());
});
