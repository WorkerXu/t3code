export const LIBRARY_CLIP_READY_MESSAGE = "t3-library-clip-ready";
export const LIBRARY_CLIP_PAYLOAD_MESSAGE = "t3-library-clip-payload";
export const LIBRARY_CLIP_ACK_MESSAGE = "t3-library-clip-ack";

export interface LibraryBookmarkletPayload {
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly html?: string | undefined;
  readonly text?: string | undefined;
  readonly selectionOnly?: boolean | undefined;
  readonly postsCaptured?: number | undefined;
}

function normalizeBookmarkletOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall through to empty string.
  }
  return "";
}

export function parseLibraryBookmarkletPayload(raw: unknown): LibraryBookmarkletPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const html = typeof rec.html === "string" && rec.html.trim().length > 0 ? rec.html : undefined;
  const text = typeof rec.text === "string" && rec.text.trim().length > 0 ? rec.text : undefined;
  if (!html && !text) return null;
  const url = typeof rec.url === "string" && rec.url.trim().length > 0 ? rec.url.trim() : undefined;
  const title =
    typeof rec.title === "string" && rec.title.trim().length > 0 ? rec.title.trim() : undefined;
  const selectionOnly = rec.selectionOnly === true ? true : undefined;
  const postsCaptured =
    typeof rec.postsCaptured === "number" &&
    Number.isInteger(rec.postsCaptured) &&
    rec.postsCaptured > 0
      ? rec.postsCaptured
      : undefined;
  return {
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    ...(html ? { html } : {}),
    ...(text ? { text } : {}),
    ...(selectionOnly ? { selectionOnly } : {}),
    ...(postsCaptured !== undefined ? { postsCaptured } : {}),
  };
}

/**
 * Generates a compact self-contained `javascript:` bookmarklet bound to `rawOrigin`
 * for clipping selected content, Discourse threads, or general web pages into the T3 Library.
 */
export function buildLibraryClipBookmarklet(rawOrigin: string): string {
  const origin = normalizeBookmarkletOrigin(rawOrigin);
  const originLiteral = JSON.stringify(origin);
  const readyLiteral = JSON.stringify(LIBRARY_CLIP_READY_MESSAGE);
  const payloadLiteral = JSON.stringify(LIBRARY_CLIP_PAYLOAD_MESSAGE);

  const lines = [
    "javascript:(function(){",
    `var O=${originLiteral},R=${readyLiteral},P=${payloadLiteral};`,
    "if(!O){return;}",
    "function T(m){",
    "var d=document.createElement('div');",
    "d.textContent=m;",
    "d.style.cssText='position:fixed;top:16px;right:16px;z-index:2147483647;max-width:340px;padding:10px 14px;border-radius:10px;background:#111827;color:#f9fafb;font:13px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 10px 25px rgba(0,0,0,.3);cursor:pointer;';",
    "d.onclick=function(){d.remove();};",
    "document.body.appendChild(d);",
    "setTimeout(function(){if(d.parentNode)d.remove();},6000);",
    "}",
    "function A(u){",
    "if(!u)return '';",
    "try{var x=new URL(u,location.href);return(x.protocol==='http:'||x.protocol==='https:')?x.href:'';}catch(e){return '';}",
    "}",
    "function F(srcRoot,dstRoot){",
    "var sImgs=srcRoot?srcRoot.querySelectorAll('img'):[];",
    "var dImgs=dstRoot.querySelectorAll('img');",
    "for(var i=0;i<dImgs.length;i++){",
    "var di=dImgs[i],si=sImgs[i];",
    "var u=(si&&si.currentSrc)||di.getAttribute('data-src')||di.getAttribute('data-original')||di.getAttribute('data-actualsrc')||di.getAttribute('src')||'';",
    "if(u.indexOf('data:')===0){u=di.getAttribute('data-src')||di.getAttribute('data-original')||'';}",
    "var abs=A(u);if(abs)di.setAttribute('src',abs);",
    "di.removeAttribute('srcset');",
    "}",
    "if(srcRoot){",
    "var sAll=srcRoot.querySelectorAll('*'),dAll=dstRoot.querySelectorAll('*');",
    "if(sAll.length===dAll.length){",
    "var rm=[];",
    "for(var j=0;j<sAll.length;j++){",
    "var cs=getComputedStyle(sAll[j]);",
    "if(cs&&cs.display==='none')rm.push(dAll[j]);",
    "}",
    "for(var k=0;k<rm.length;k++){if(rm[k].parentNode)rm[k].parentNode.removeChild(rm[k]);}",
    "}",
    "}",
    "var det=dstRoot.querySelectorAll('details');",
    "for(var m=0;m<det.length;m++)det[m].setAttribute('open','');",
    "var bad=dstRoot.querySelectorAll('script,style,noscript,iframe,object,embed,[hidden],[aria-hidden=\"true\"]');",
    "for(var n=0;n<bad.length;n++)bad[n].remove();",
    "}",
    "function D(root){",
    "var qs=root.querySelectorAll('aside.quote');",
    "for(var i=0;i<qs.length;i++){",
    "var q=qs[i],bq=document.createElement('blockquote');",
    "var u=q.getAttribute('data-username');if(u)bq.setAttribute('data-username',u);",
    "while(q.firstChild)bq.appendChild(q.firstChild);",
    "if(q.parentNode)q.parentNode.replaceChild(bq,q);",
    "}",
    "var obs=root.querySelectorAll('aside.onebox');",
    "for(var j=0;j<obs.length;j++){",
    "var ob=obs[j],dv=document.createElement('div');dv.className='onebox-preserved';",
    "while(ob.firstChild)dv.appendChild(ob.firstChild);",
    "if(ob.parentNode)ob.parentNode.replaceChild(dv,ob);",
    "}",
    "var noise=root.querySelectorAll('.post-controls,.post-menu-area,.topic-map,.lightbox-wrapper .meta,.quote-controls,.cooked-selection-barrier');",
    "for(var k=0;k<noise.length;k++)noise[k].remove();",
    "}",
    "var html='',text='',selOnly=false,postsCount=0;",
    "var sel=window.getSelection&&window.getSelection();",
    "var selTxt=sel?String(sel).trim():'';",
    "if(sel&&!sel.isCollapsed&&sel.rangeCount>0&&selTxt.length>0){",
    "var box=document.createElement('div');",
    "for(var r=0;r<sel.rangeCount;r++)box.appendChild(sel.getRangeAt(r).cloneContents());",
    "D(box);F(null,box);",
    "html=box.innerHTML;text=selTxt;selOnly=true;",
    "}else{",
    "var posts=document.querySelectorAll('#topic .topic-post,.post-stream .topic-post');",
    "if(posts.length>0){",
    "var wrap=document.createElement('article');",
    "var h1=document.createElement('h1');",
    "var tEl=document.querySelector('#topic-title h1,.fancy-title,h1');",
    "h1.textContent=(tEl&&tEl.textContent?tEl.textContent.trim():'')||document.title||'';",
    "wrap.appendChild(h1);",
    "for(var pi=0;pi<posts.length;pi++){",
    "var p=posts[pi];",
    "var pcs=getComputedStyle(p);if(pcs&&pcs.display==='none')continue;",
    "var cooked=p.querySelector('.cooked');if(!cooked)continue;",
    "var cc=cooked.cloneNode(true);F(cooked,cc);D(cc);",
    "var sec=document.createElement('section');",
    "var art=p.querySelector('article[data-post-number]');",
    "var num=(art&&art.getAttribute('data-post-number'))||(p.querySelector('.post-number')&&p.querySelector('.post-number').textContent.trim())||String(postsCount+1);",
    "var authEl=p.querySelector('.names .first a,.username a,.names a');",
    "var auth=authEl?authEl.textContent.trim():'';",
    "var dtEl=p.querySelector('.post-date span[title],.relative-date,time');",
    "var dt=dtEl?(dtEl.getAttribute('title')||dtEl.getAttribute('datetime')||dtEl.textContent.trim()):'';",
    "var hd=document.createElement('h2');",
    "hd.textContent='#'+num+(auth?' '+auth:'')+(dt?' ('+dt+')':'');",
    "sec.appendChild(hd);sec.appendChild(cc);wrap.appendChild(sec);",
    "postsCount++;",
    "}",
    "html=wrap.innerHTML;text=wrap.textContent||'';",
    "}else{",
    "function L(e){return e?String(e.innerText||e.textContent||'').trim().length:0;}",
    "var arts=document.querySelectorAll('article'),mn=document.querySelector('main')||document.querySelector('[role=\"main\"]'),bd=document.body,bl=L(bd),ml=L(mn),root=bd;",
    "if(arts.length===1){var al=L(arts[0]),rl=ml>0?ml:bl;if(al>0&&(rl===0||al>=rl*0.55))root=arts[0];}",
    "if(root===bd&&mn&&ml>0&&(bl===0||ml>=bl*0.45))root=mn;",
    "var cl=root.cloneNode(true);F(root,cl);D(cl);",
    "html=cl.innerHTML;text=root.innerText||'';",
    "}",
    "}",
    "var payload={url:location.href,title:document.title||'',html:html,text:text,selectionOnly:selOnly};",
    "if(postsCount>0)payload.postsCaptured=postsCount;",
    "var nonce=Math.random().toString(36).slice(2)+Date.now().toString(36);",
    "var done=false,timer=null,win=null;",
    "function fb(){",
    "if(done)return;done=true;window.removeEventListener('message',onM);",
    "if(timer)clearTimeout(timer);",
    "var cb=navigator.clipboard;",
    "if(cb&&cb.write&&window.ClipboardItem){",
    "cb.write([new ClipboardItem({'text/html':new Blob([payload.html||''],{type:'text/html'}),'text/plain':new Blob([payload.text||payload.url||''],{type:'text/plain'})})]).then(function(){",
    "T('已复制正文，请切到 T3 资料库「剪藏网页」粘贴');",
    "}).catch(function(){",
    "if(cb.writeText){cb.writeText(payload.text||payload.url||'').then(function(){T('已复制纯文本，请切到 T3 资料库「剪藏网页」粘贴');}).catch(function(){T('浏览器拦截了弹窗和剪贴板，请手动复制正文到 T3「剪藏网页」粘贴');});}else{T('浏览器拦截了弹窗，请手动复制正文到 T3「剪藏网页」粘贴');}",
    "});",
    "}else if(cb&&cb.writeText){",
    "cb.writeText(payload.text||payload.url||'').then(function(){T('已复制纯文本，请切到 T3 资料库「剪藏网页」粘贴');}).catch(function(){T('浏览器拦截了弹窗，请手动复制正文到 T3「剪藏网页」粘贴');});",
    "}else{",
    "T('浏览器拦截了弹窗，请手动复制正文到 T3「剪藏网页」粘贴');",
    "}",
    "}",
    "function onM(e){",
    "if(done||e.origin!==O||e.source!==win||!e.data||e.data.type!==R||e.data.nonce!==nonce)return;",
    "done=true;window.removeEventListener('message',onM);if(timer)clearTimeout(timer);",
    "try{win.postMessage({type:P,nonce:nonce,payload:payload},O);T('已发送到 T3 资料库');}catch(err){done=false;fb();}",
    "}",
    "window.addEventListener('message',onM);",
    "var u=O+'/library?clip=1&clipNonce='+encodeURIComponent(nonce)+'&clipPopup=1';",
    "var mob=(navigator.maxTouchPoints>1&&Math.min(screen.width,screen.height)<=1024)||window.innerWidth<768;",
    "if(mob){win=window.open(u,'_blank');}else{var pw=680,ph=780,pl=Math.max(0,Math.round((window.screenX||0)+((window.outerWidth||screen.width||1280)-pw)/2)),pt=Math.max(0,Math.round((window.screenY||0)+((window.outerHeight||screen.height||800)-ph)/2));win=window.open(u,'t3_library_clip','width='+pw+',height='+ph+',left='+pl+',top='+pt+',resizable=yes,scrollbars=yes');}",
    "if(!win){fb();return;}",
    "timer=setTimeout(fb,2500);",
    "})();",
  ];

  return lines.join("");
}
