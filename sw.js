const CACHE='golara-v19';
const ASSETS=['./','./index.html','./manifest.json','./icon-192.png','./icon-512.png'];
/* GitHub Pages يرسل Cache-Control: max-age=600؛ بدون no-store قد يخدم المتصفح
   index.html قديمة حتى 10 دقائق بعد النشر رغم رفع نسخة الكاش هنا. */
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS.map(u=>new Request(u,{cache:'no-store'})))).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const url=new URL(e.request.url);
  if(url.origin!==self.location.origin)return;
  const fresh=e.request.mode==='navigate'||/\/(index\.html|sw\.js|version\.json|manifest\.json)?$/.test(url.pathname);
  const req=fresh?new Request(e.request,{cache:'no-store'}):e.request;
  e.respondWith(fetch(req).then(r=>{const copy=r.clone();caches.open(CACHE).then(c=>c.put(e.request,copy));return r;}).catch(()=>caches.match(e.request).then(r=>r||caches.match('./index.html'))));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
    for(const c of cs){ if('focus' in c) return c.focus(); }
    return clients.openWindow('./index.html');
  }));
});
