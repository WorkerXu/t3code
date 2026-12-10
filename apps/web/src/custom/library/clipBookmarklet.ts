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
 * for clipping selected content, Discourse threads, same-origin iframes, or general web pages into the T3 Library.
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
    "var ZE=null;try{ZE=new RegExp('^\\\\p{Extended_Pictographic}$','u');}catch(e){}",
    "function ZP(s,o){if(o<=0)return '';var lo=s.charCodeAt(o-1);if(o>=2&&lo>=0xdc00&&lo<=0xdfff){var hi=s.charCodeAt(o-2);if(hi>=0xd800&&hi<=0xdbff)return s.slice(o-2,o);}return s.slice(o-1,o);}",
    "function ZN(s,o){if(o>=s.length)return '';var hi=s.charCodeAt(o);if(o+1<s.length&&hi>=0xd800&&hi<=0xdbff){var lo=s.charCodeAt(o+1);if(lo>=0xdc00&&lo<=0xdfff)return s.slice(o,o+2);}return s.slice(o,o+1);}",
    "function Z(v){if(!v)return '';var c=String(v).replace(/[\\u200B\\u200C\\u200E\\u200F\\u202A-\\u202E\\u2060-\\u2064\\uFEFF]+/g,'');if(c.indexOf('\\u200D')===-1)return c;if(ZE){return c.replace(/\\u200D/g,function(_m,o,s){var p=ZP(s,o),n=ZN(s,o+1),cp=p&&p.codePointAt?p.codePointAt(0):0;return ((cp===0xfe0f||(cp>=0x1f3fb&&cp<=0x1f3ff)||ZE.test(p))&&ZE.test(n))?'\\u200D':'';});}return c.replace(/\\u200D+/g,'');}",
    "function CT(v){return Z(v).replace(/[\\u0000-\\u001f\\u007f]+/g,' ').replace(/\\s+/g,' ').trim();}",
    "function T(m){",
    "var d=document.createElement('div');",
    "d.textContent=m;",
    "d.style.cssText='position:fixed;top:16px;right:16px;z-index:2147483647;max-width:340px;padding:10px 14px;border-radius:10px;background:#111827;color:#f9fafb;font:13px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 10px 25px rgba(0,0,0,.3);cursor:pointer;';",
    "d.onclick=function(){d.remove();};",
    "document.body.appendChild(d);",
    "setTimeout(function(){if(d.parentNode)d.remove();},6000);",
    "}",
    "function B(doc){var cs=[];if(doc&&doc.baseURI)cs.push(doc.baseURI);try{if(doc&&doc.defaultView&&doc.defaultView.location&&doc.defaultView.location.href)cs.push(doc.defaultView.location.href);}catch(e){}cs.push(location.href);for(var i=0;i<cs.length;i++){if(cs[i]&&(cs[i].indexOf('http://')===0||cs[i].indexOf('https://')===0))return cs[i];}return location.href;}",
    "function A(u,b){",
    "if(!u)return '';",
    "try{var x=new URL(String(u).trim(),b||location.href);return(x.protocol==='http:'||x.protocol==='https:')?x.href:'';}catch(e){return '';}",
    "}",
    "function CS(win,el){try{var v=win||(el&&el.ownerDocument&&el.ownerDocument.defaultView)||window;return v&&v.getComputedStyle?v.getComputedStyle(el):null;}catch(e){return null;}}",
    "function C(rootDoc,maxD){var lim=maxD||3,out=[{doc:rootDoc,win:rootDoc.defaultView||window,d:0}],seen=[rootDoc],q=[out[0]];while(q.length){var cur=q.shift();if(!cur||cur.d>=lim)continue;var fs=cur.doc.querySelectorAll('iframe');for(var i=0;i<fs.length;i++){var fr=fs[i];var cs=CS(cur.win,fr);if(cs&&(cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse'))continue;var rc=null;try{rc=fr.getBoundingClientRect();}catch(e){}if(!rc||rc.width<200||rc.height<150)continue;try{var cd=fr.contentDocument,cw=fr.contentWindow;if(!cd||!cd.body||!cw||seen.indexOf(cd)!==-1)continue;void cd.location.href;seen.push(cd);var item={doc:cd,win:cw,d:cur.d+1};out.push(item);q.push(item);}catch(e){}}}return out;}",
    "function F(srcRoot,dstRoot,fbDoc){",
    "var od=(srcRoot&&srcRoot.ownerDocument)||fbDoc||(dstRoot&&dstRoot.ownerDocument)||document;",
    "var ow=(od&&od.defaultView)||window,base=B(od),td=(dstRoot&&dstRoot.ownerDocument)||document;",
    "var rm=[];",
    "if(srcRoot){",
    "var sAll=srcRoot.querySelectorAll('*'),dAll=dstRoot.querySelectorAll('*');",
    "if(sAll.length===dAll.length){",
    "for(var j=0;j<sAll.length;j++){var cs=CS(ow,sAll[j]);if(cs&&cs.display==='none')rm.push(dAll[j]);}",
    "}",
    "}",
    "var sImgs=srcRoot?srcRoot.querySelectorAll('img'):[];",
    "var dImgs=dstRoot.querySelectorAll('img');",
    "for(var i=0;i<dImgs.length;i++){",
    "var di=dImgs[i],si=sImgs[i],cSrc=si&&si.currentSrc?String(si.currentSrc):'';",
    "var u=(cSrc&&(cSrc.indexOf('http://')===0||cSrc.indexOf('https://')===0)?cSrc:'')||di.getAttribute('data-src')||di.getAttribute('data-original')||di.getAttribute('data-actualsrc')||di.getAttribute('src')||'';",
    "if(u.indexOf('data:')===0){u=di.getAttribute('data-src')||di.getAttribute('data-original')||'';}",
    "var abs=A(u,base);if(abs)di.setAttribute('src',abs);",
    "di.removeAttribute('srcset');",
    "}",
    "for(var k=0;k<rm.length;k++){if(rm[k].parentNode)rm[k].parentNode.removeChild(rm[k]);}",
    "var ls=dstRoot.querySelectorAll('a[href]');",
    "for(var li=0;li<ls.length;li++){var hr=(ls[li].getAttribute('href')||'').trim();if(!hr||hr.indexOf('#')===0||/^(mailto|tel|javascript|data|blob):/i.test(hr))continue;var ah=A(hr,base);if(ah)ls[li].setAttribute('href',ah);}",
    "var lzs=dstRoot.querySelectorAll('[data-src]');",
    "for(var lz=0;lz<lzs.length;lz++){var pl=lzs[lz];if(!pl.tagName||pl.tagName.toLowerCase()==='img'||pl.querySelector('img')||Z(pl.textContent||'').trim().length>0)continue;var lu=A(pl.getAttribute('data-src')||'',base);if(!lu)continue;if(pl.getAttribute('data-placeholder')==='true'||/\\.(png|jpe?g|gif|webp|avif|svg|bmp)(\\?|$)/i.test(lu)){var im=td.createElement('img');im.setAttribute('src',lu);pl.appendChild(im);}}",
    "var det=dstRoot.querySelectorAll('details');",
    "for(var m=0;m<det.length;m++)det[m].setAttribute('open','');",
    "var bad=dstRoot.querySelectorAll('script,style,noscript,iframe,object,embed,[hidden],[aria-hidden=\"true\"]');",
    "for(var n=0;n<bad.length;n++)bad[n].remove();",
    "}",
    "function D(root){",
    "var td=(root&&root.ownerDocument)||document;",
    "var qs=root.querySelectorAll('aside.quote');",
    "for(var i=0;i<qs.length;i++){",
    "var q=qs[i],bq=td.createElement('blockquote');",
    "var u=q.getAttribute('data-username');if(u)bq.setAttribute('data-username',u);",
    "while(q.firstChild)bq.appendChild(q.firstChild);",
    "if(q.parentNode)q.parentNode.replaceChild(bq,q);",
    "}",
    "var obs=root.querySelectorAll('aside.onebox');",
    "for(var j=0;j<obs.length;j++){",
    "var ob=obs[j],dv=td.createElement('div');dv.className='onebox-preserved';",
    "while(ob.firstChild)dv.appendChild(ob.firstChild);",
    "if(ob.parentNode)ob.parentNode.replaceChild(dv,ob);",
    "}",
    "var noise=root.querySelectorAll('.post-controls,.post-menu-area,.topic-map,.lightbox-wrapper .meta,.quote-controls,.cooked-selection-barrier');",
    "for(var k=0;k<noise.length;k++)noise[k].remove();",
    "}",
    "function L(e){return e?Z(String(e.innerText||e.textContent||'')).replace(/\\s+/g,' ').trim().length:0;}",
    "function PR(doc){if(!doc||!doc.body)return null;var arts=doc.querySelectorAll('article'),mn=doc.querySelector('main')||doc.querySelector('[role=\"main\"]'),bd=doc.body,bl=L(bd),ml=L(mn),rt=bd;if(arts.length===1){var al=L(arts[0]),rl=ml>0?ml:bl;if(al>0&&(rl===0||al>=rl*0.55))rt=arts[0];}if(rt===bd&&mn&&ml>0&&(bl===0||ml>=bl*0.45))rt=mn;return rt;}",
    "var docs=C(document,3),html='',text='',selOnly=false,postsCount=0,activeDoc=document;",
    "for(var si=0;si<docs.length;si++){",
    "var en=docs[si],sel=null;try{sel=en.win&&en.win.getSelection?en.win.getSelection():null;}catch(e){}",
    "var selTxt=sel?Z(String(sel)).trim():'';",
    "if(sel&&!sel.isCollapsed&&sel.rangeCount>0&&selTxt.length>0){",
    "var box=en.doc.createElement('div');",
    "for(var r=0;r<sel.rangeCount;r++)box.appendChild(sel.getRangeAt(r).cloneContents());",
    "D(box);F(null,box,en.doc);",
    "html=box.innerHTML;text=selTxt;selOnly=true;activeDoc=en.doc;break;",
    "}",
    "}",
    "if(!selOnly){",
    "var posts=document.querySelectorAll('#topic .topic-post,.post-stream .topic-post');",
    "if(posts.length>0){",
    "var wrap=document.createElement('article');",
    "var h1=document.createElement('h1');",
    "var tEl=document.querySelector('#topic-title h1,.fancy-title,h1');",
    "h1.textContent=CT(tEl&&tEl.textContent?tEl.textContent:'')||CT(document.title)||'';",
    "wrap.appendChild(h1);",
    "for(var pi=0;pi<posts.length;pi++){",
    "var p=posts[pi];",
    "var pcs=CS(window,p);if(pcs&&pcs.display==='none')continue;",
    "var cooked=p.querySelector('.cooked');if(!cooked)continue;",
    "var cc=cooked.cloneNode(true);F(cooked,cc,document);D(cc);",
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
    "html=wrap.innerHTML;text=Z(wrap.textContent||'');",
    "}else{",
    "var root=PR(document),topLen=L(root),bestLen=topLen;",
    "for(var di=1;di<docs.length;di++){var fd=docs[di].doc,fr=PR(fd),fl=L(fr);if(((fl>=80&&fl>topLen*1.15)||(topLen<600&&fl>topLen))&&fl>bestLen){activeDoc=fd;root=fr;bestLen=fl;}}",
    "var cl=root.cloneNode(true);F(root,cl,activeDoc);D(cl);",
    "html=cl.innerHTML;text=Z(root.innerText||root.textContent||'');",
    "}",
    "}",
    "var title=CT(document.title)||(activeDoc!==document?CT(activeDoc.title):'')||'';",
    "var payload={url:location.href,title:title,html:html,text:text,selectionOnly:selOnly};",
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
    "if(cb.writeText){cb.writeText(payload.text||payload.url||'').then(function(){T('已复制纯文本，请切到 T3 资料库「剪藏网页」粘贴');}).catch(function(){T('浏览器拦截了弹窗和剪贴板，请手动复制正文到 T3「剪藏网页」粘贴');});}else{T('浏览器拦截了弹窗和剪贴板，请手动复制正文到 T3「剪藏网页」粘贴');}",
    "});",
    "}else if(cb&&cb.writeText){",
    "cb.writeText(payload.text||payload.url||'').then(function(){T('已复制纯文本，请切到 T3 资料库「剪藏网页」粘贴');}).catch(function(){T('浏览器拦截了弹窗和剪贴板，请手动复制正文到 T3「剪藏网页」粘贴');});",
    "}else{",
    "T('浏览器拦截了弹窗和剪贴板，请手动复制正文到 T3「剪藏网页」粘贴');",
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
