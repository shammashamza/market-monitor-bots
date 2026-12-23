self.addEventListener("install",e=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(clients.claim()));
// Web Push: notifications arrive even when the app is fully closed.
self.addEventListener("push",e=>{
  let d={title:"Market Monitor",body:"New alert"};
  try{d={...d,...e.data.json()};}catch(err){if(e.data)d.body=e.data.text();}
  e.waitUntil(self.registration.showNotification(d.title,{
    body:d.body,icon:"icon.png",badge:"icon.png",
    vibrate:[250,100,250,100,500],renotify:true,tag:d.tag||"mmb-alert",
    data:{url:d.url||"./"}
  }));
});
self.addEventListener("pushsubscriptionchange",e=>{
  e.waitUntil(self.registration.pushManager.getSubscription().then(s=>{
    if(s)return s;
    return self.registration.pushManager.subscribe(e.oldSubscription?{userVisibleOnly:true,applicationServerKey:e.oldSubscription.options.applicationServerKey}:{userVisibleOnly:true});
  }).catch(()=>{}));
});
self.addEventListener("notificationclick",e=>{e.notification.close();const url=(e.notification.data&&e.notification.data.url)||"./";e.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(cs=>{for(const c of cs){if("focus" in c)return c.focus();}return clients.openWindow(url);}));});
