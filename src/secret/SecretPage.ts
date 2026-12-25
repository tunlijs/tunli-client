export const renderSecretPage = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Send a secret · tunli</title><style>
:root{font-family:system-ui,-apple-system,sans-serif;color-scheme:light dark}
body{max-width:680px;margin:0 auto;padding:6vh 24px}p{line-height:1.5}.hint{color:#777;font-size:.9rem}
textarea{box-sizing:border-box;width:100%;min-height:220px;padding:12px;font:14px ui-monospace,monospace;border:1px solid #8888;border-radius:10px}
button{font:inherit;margin-top:12px;padding:9px 18px;cursor:pointer}
</style></head><body><h1>Send a secret</h1>
<p>A tunli user asked you to send them a password, key or other confidential text. It is encrypted in your browser and can only be sent once.</p>
<p class="hint">This page is run by that user, not by tunli. Only enter something if you know who sent you the link.</p>
<form id="form"><textarea id="text" required autofocus autocomplete="off" spellcheck="false" aria-label="Secret"></textarea><button id="send">Send</button></form>
<p id="status" aria-live="polite"></p>
<script>
'use strict';
const form=document.getElementById('form'),text=document.getElementById('text'),button=document.getElementById('send'),status=document.getElementById('status');
const rawKey=location.hash.slice(1);
if(!window.isSecureContext){button.disabled=true;status.textContent='This page needs HTTPS to encrypt. Ask for an https link.'}
else if(!/^[A-Za-z0-9_-]{43}$/.test(rawKey)){button.disabled=true;status.textContent='This link is incomplete. Ask for the full link, including the part after #.'}
form.onsubmit=async event=>{
  event.preventDefault();button.disabled=true;status.textContent='Sending…';
  try{
    const bytes=Uint8Array.from(atob(rawKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt']);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const data=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(text.value)));
    const body=new Uint8Array(12+data.length);body.set(iv);body.set(data,12);
    const response=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/octet-stream'},body});
    if(!response.ok){let reply={};try{reply=await response.json()}catch{}throw new Error(reply.message||'Request failed ('+response.status+')')}
    text.value='';form.hidden=true;status.textContent='Sent. You can close this page.';
  }catch(error){button.disabled=false;status.textContent='Not sent: '+error.message}
};
</script></body></html>`
