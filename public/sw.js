const CACHE='personal-os-shell-v2';
const SHELL=['/','/manifest.webmanifest','/icon.svg'];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',event=>{if(event.request.method!=='GET'||new URL(event.request.url).origin!==self.location.origin||new URL(event.request.url).pathname.startsWith('/api/'))return;event.respondWith(fetch(event.request).then(response=>{if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy));}return response;}).catch(()=>caches.match(event.request).then(cached=>cached||caches.match('/'))));});
self.addEventListener('push',event=>{
 let payload={title:'Personal OS reminder',body:'You have an update in Personal OS.',url:'/'};
 try{if(event.data)payload={...payload,...event.data.json()};}catch{if(event.data)payload.body=event.data.text();}
 const url=typeof payload.url==='string'&&payload.url.startsWith('/')?payload.url:'/';
 event.waitUntil(self.registration.showNotification(String(payload.title||'Personal OS reminder'),{
  body:String(payload.body||'You have an update in Personal OS.'),
  icon:'/icon.svg',badge:'/icon.svg',tag:payload.tag||'personal-os-reminder',
  data:{url}
 }));
});
self.addEventListener('notificationclick',event=>{
 event.notification.close();
 const target=event.notification.data&&typeof event.notification.data.url==='string'&&event.notification.data.url.startsWith('/')?event.notification.data.url:'/';
 event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(clients=>{
  for(const client of clients){if('focus' in client){client.navigate(target);return client.focus();}}
  return self.clients.openWindow(target);
 }));
});
