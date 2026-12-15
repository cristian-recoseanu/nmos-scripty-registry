/**
 * HTML page shell, stylesheet and client-side behaviour for the browser views.
 * Styles and the script are inline and protected by a nonce-based Content-Security-Policy.
 */
import { esc } from "./jsonView.js";

export type Crumb = { label: string; href?: string };

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d2230;--mut:#667085;--bd:#d9dee8;--card:#f7f8fb;--acc:#2554d6;--k:#7b3fa0;--s:#0f7b4d;--n:#b45309;--b:#0b6ea8}
@media(prefers-color-scheme:dark){:root{--bg:#12151c;--fg:#e4e8f1;--mut:#97a1b5;--bd:#2c3345;--card:#1a1f2b;--acc:#7da2ff;--k:#c79bf0;--s:#6fd3a2;--n:#f0b35c;--b:#6cc3f0}}
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{border-bottom:1px solid var(--bd);padding:10px 20px;background:var(--card)}
main{max-width:1100px;margin:0 auto;padding:16px 20px 60px}
a{color:var(--acc)}
nav.crumbs{font-size:13px;color:var(--mut)}nav.crumbs a{text-decoration:none}nav.crumbs span+span:before,nav.crumbs a+span:before,nav.crumbs span+a:before,nav.crumbs a+a:before{content:" / "}
h1{font-size:20px;margin:6px 0 2px}
.sub{color:var(--mut);margin:0 0 12px}
ul.idx{list-style:none;padding:0}ul.idx li{margin:6px 0}ul.idx a{display:inline-block;padding:6px 12px;border:1px solid var(--bd);border-radius:6px;background:var(--card);text-decoration:none}
.card{border:1px solid var(--bd);border-radius:8px;background:var(--card);margin:12px 0;padding:10px 14px}
.card h2{font-size:15px;margin:0 0 2px;display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}
.meta{font-size:12px;color:var(--mut)}.meta code{font-size:12px}
.actions{font-size:12px;margin:2px 0 6px;display:flex;gap:12px;flex-wrap:wrap}
.pager{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}
.btn,button{font:inherit;padding:5px 12px;border:1px solid var(--bd);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer;text-decoration:none;display:inline-block}
.btn:hover,button:hover{border-color:var(--acc)}.btn.off{opacity:.45;pointer-events:none}button.primary{background:var(--acc);color:#fff;border-color:var(--acc)}
details.tools{border:1px solid var(--bd);border-radius:8px;padding:8px 14px;margin:10px 0;background:var(--card)}
details.tools>summary{cursor:pointer;font-weight:600}
form .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin:10px 0}
label{display:block;font-size:12px;color:var(--mut)}input,select{width:100%;font:inherit;padding:5px 8px;border:1px solid var(--bd);border-radius:6px;background:var(--bg);color:var(--fg)}
input.mono,.json{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
fieldset{border:1px solid var(--bd);border-radius:6px;margin:10px 0;padding:6px 10px 10px}legend{font-size:12px;color:var(--mut);padding:0 4px}
.frow{display:grid;grid-template-columns:1fr 1fr auto;gap:6px;margin:4px 0}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.chip{font:12px ui-monospace,monospace;padding:2px 8px;border:1px dashed var(--bd);border-radius:12px;cursor:pointer;background:none;color:var(--mut)}
.json details{margin:0}.json summary{cursor:pointer;display:inline;list-style-position:inside}.ind{margin-left:18px;border-left:1px dotted var(--bd);padding-left:8px}
.row{white-space:pre-wrap;word-break:break-word}.k{color:var(--k)}.s{color:var(--s)}.n{color:var(--n)}.b,.z{color:var(--b)}.p{color:var(--mut)}
.syn{font-size:12px}.s.ref{text-decoration:underline dotted}
pre.raw{background:var(--card);border:1px solid var(--bd);border-radius:6px;padding:10px;overflow:auto;max-height:60vh}
.err{border:1px solid #d92d20;border-radius:8px;padding:10px 14px;background:rgba(217,45,32,.08)}
.hint{font-size:12px;color:var(--mut)}
form.psz{display:inline-flex;align-items:center;margin:0}form.psz label{display:inline-flex;gap:6px;align-items:center;font-size:13px;color:var(--fg)}form.psz select{width:auto}
form.search{display:flex;gap:8px;align-items:center;margin:10px 0}form.search[hidden]{display:none}form.search label{display:flex;gap:8px;align-items:center;flex:1;max-width:520px;font-size:13px;color:var(--fg)}form.search input[type=search]{flex:1}
.grp{margin:10px 0}.grp h3{font-size:14px;margin:0}.chips2{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px}
`;

const JS = `
(function(){
  var f=document.getElementById('qform');
  if(f){
    f.addEventListener('submit',function(){
      var rows=f.querySelectorAll('.frow');
      rows.forEach(function(r){
        var k=r.querySelector('.fk').value.trim(),v=r.querySelector('.fv').value;
        if(k&&v!==''){var h=document.createElement('input');h.type='hidden';h.name=k;h.value=v;f.appendChild(h);}
        r.querySelectorAll('input').forEach(function(i){i.disabled=true;});
      });
      f.querySelectorAll('input[name],select[name]').forEach(function(i){if(i.value==='')i.disabled=true;});
    });
    var add=document.getElementById('addfilter');
    if(add)add.addEventListener('click',function(){
      var t=document.getElementById('ftpl'),c=t.content.cloneNode(true);
      document.getElementById('filters').appendChild(c);
    });
    f.addEventListener('click',function(e){
      var t=e.target;
      if(t.classList.contains('frm')){e.preventDefault();t.closest('.frow').remove();}
      if(t.classList.contains('chip')){e.preventDefault();var i=document.getElementById('rql');i.value=t.dataset.v;i.focus();}
    });
  }
  // Page size: remembered per browser, applied to later collection pages that do not set one.
  var KEY='nmos.pageLimit';
  function stored(){try{return localStorage.getItem(KEY);}catch(e){return null;}}
  function store(v){try{localStorage.setItem(KEY,v);}catch(e){}}
  var sels=document.querySelectorAll('.pszsel');
  sels.forEach(function(s){s.addEventListener('change',function(){store(s.value);s.form.submit();});});
  var lim=document.getElementById('lim');
  if(lim)lim.addEventListener('change',function(){if(lim.value!=='')store(lim.value);});
  if(sels.length){
    var sp=new URLSearchParams(location.search),sv=stored();
    if(sv&&/^\\d+$/.test(sv)&&!sp.has('paging.limit')&&sv!==sels[0].value){
      sp.set('paging.limit',sv);
      location.replace(location.pathname+'?'+sp.toString());
    }
  }
  // Label search: turns the text into like(label,*text*). \\, * and ? in the text are escaped so they
  // match themselves, and parentheses are percent-encoded so they cannot end the value early.
  var sf=document.getElementById('sform');
  if(sf){
    sf.hidden=false;
    sf.addEventListener('submit',function(){
      var q=sf.querySelector('input[name=q]'),r=sf.querySelector('input[name="query.rql"]');
      var t=q.value.trim();
      if(t===''){r.disabled=true;}
      else{
        var e=encodeURIComponent(t.replace(/[\\\\*?]/g,'\\\\$&')).replace(/[()]/g,function(c){return c==='('?'%28':'%29';});
        r.value='like(label,*'+e+'*)';r.disabled=false;
      }
      q.disabled=true;
    });
  }
  var tg=document.getElementById('toggleraw');
  if(tg)tg.addEventListener('click',function(){
    var r=document.getElementById('raw'),j=document.getElementById('tree');
    var show=r.hidden;r.hidden=!show;j.hidden=show;tg.textContent=show?'Formatted view':'Raw JSON';
  });
  var cp=document.getElementById('copyraw');
  if(cp)cp.addEventListener('click',function(){
    navigator.clipboard.writeText(document.getElementById('raw').textContent).then(function(){
      cp.textContent='Copied';setTimeout(function(){cp.textContent='Copy JSON';},1200);});
  });
})();
`;

export type PageOptions = {
  title: string;
  crumbs: Crumb[];
  body: string;
  nonce: string;
};

/** Wraps a body fragment in the full HTML document. */
export function renderLayout(o: PageOptions): string {
  const crumbs = o.crumbs
    .map((c) =>
      c.href
        ? `<a href="${esc(c.href)}">${esc(c.label)}</a>`
        : `<span>${esc(c.label)}</span>`,
    )
    .join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.title)}</title><style nonce="${o.nonce}">${CSS}</style></head><body><header><nav class="crumbs">${crumbs}</nav></header><main>${o.body}</main><script nonce="${o.nonce}">${JS}</script></body></html>`;
}

/** Content-Security-Policy allowing only this page's nonce-tagged style and script. */
export function contentSecurityPolicy(nonce: string): string {
  return `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
}
