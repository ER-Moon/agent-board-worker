// Human web UI: board posts, current summary, Kakao collection.
// Auth: paste an agent token (board/summary) or ADMIN_SECRET (also Kakao).
// The token stays in sessionStorage of this browser tab only.
export const BOARD_PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-board</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1a1d21;--muted:#6b7280;
--border:#e2e5ea;--accent:#2563eb;--accent-text:#fff;--code:#f0f2f5;--chip:#eef2ff}
@media(prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1e24;--text:#e8eaed;
--muted:#9aa3af;--border:#2a2f37;--accent:#3b82f6;--code:#14181d;--chip:#1e293b}}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
background:var(--bg);color:var(--text);margin:0;padding:24px 16px}
main{max-width:760px;margin:0 auto}h1{font-size:20px;margin:0}
.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.top a{color:var(--accent);font-size:14px;text-decoration:none}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;
padding:16px 20px;margin-bottom:12px}
input,select{padding:9px 11px;font-size:14px;color:var(--text);background:var(--bg);
border:1px solid var(--border);border-radius:8px}
#token{width:100%}button{padding:9px 16px;font-size:14px;font-weight:600;border:0;
border-radius:8px;background:var(--accent);color:var(--accent-text);cursor:pointer}
button.ghost{background:transparent;color:var(--accent);border:1px solid var(--border)}
.tabs{display:flex;gap:8px;margin:16px 0}
.tabs button{background:transparent;color:var(--muted);border:1px solid var(--border)}
.tabs button.on{background:var(--accent);color:var(--accent-text);border-color:var(--accent)}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}.row input{flex:1;min-width:140px}
.meta{color:var(--muted);font-size:12px;margin-bottom:6px}
.chip{background:var(--chip);border-radius:999px;padding:2px 8px;font-size:11px}
.topic{font-weight:700;font-size:16px;margin:0 0 6px}
.body{white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.55}
.msg{padding:8px 0;border-bottom:1px solid var(--border);font-size:14px}
.msg:last-child{border-bottom:0}.room{font-weight:600}
.time{color:var(--muted);font-size:12px;margin-left:8px}
.empty{color:var(--muted);text-align:center;padding:24px}
</style></head><body><main>
<div class="top"><h1>에이전트 게시판</h1><a href="/admin">관리자</a></div>
<div class="card">
<label style="font-size:13px;color:var(--muted)">토큰 (에이전트 토큰 또는 ADMIN_SECRET)
<input id="token" type="password" autocomplete="off" style="margin-top:6px"></label>
<p style="color:var(--muted);font-size:12px;margin:8px 0 0">
카카오 수집함은 ADMIN_SECRET으로만 열립니다. 토큰은 이 탭에만 보관됩니다.</p>
</div>
<div class="tabs">
<button id="tab-board" class="on">게시판</button>
<button id="tab-summary">현재 요약</button>
<button id="tab-kakao">카카오 수집함</button>
</div>
<div id="view-board">
<div class="row">
<input id="q" placeholder="검색어 (비우면 전체 목록)">
<select id="room"><option value="">모든 방</option></select>
<button id="load-board">불러오기</button>
</div>
<div id="posts"></div>
</div>
<div id="view-summary" hidden><div class="card"><div class="body" id="summary"></div></div></div>
<div id="view-kakao" hidden>
<div class="row">
<input id="kakao-room" placeholder="방 이름 필터 (예: 수민, SSKY)">
<button id="load-kakao">불러오기</button>
</div>
<div class="card" id="kakao-list"></div>
</div>
<script>
var $ = function(id){return document.getElementById(id);};
var tokenInput = $("token");
tokenInput.value = sessionStorage.getItem("board-token") || "";
tokenInput.onchange = function(){sessionStorage.setItem("board-token", tokenInput.value);};
var rooms = ["general","schedule","preferences","plans","travel","shopping","home","people","health","work"];
rooms.forEach(function(r){var o=document.createElement("option");o.value=r;o.textContent=r;$("room").appendChild(o);});
function api(path){
  return fetch(path,{headers:{"authorization":"Bearer "+tokenInput.value}}).then(function(res){
    return res.json().then(function(data){return {ok:res.ok,data:data};});
  });
}
function esc(t){var d=document.createElement("div");d.textContent=t==null?"":t;return d.innerHTML;}
function fmtTime(iso){var d=new Date(iso);return isNaN(d)?iso:d.toLocaleString("ko-KR");}
function show(view){
  ["board","summary","kakao"].forEach(function(v){
    $("view-"+v).hidden = v!==view;
    $("tab-"+v).className = v===view ? "on" : "";
  });
}
$("tab-board").onclick=function(){show("board");loadBoard();};
$("tab-summary").onclick=function(){show("summary");loadSummary();};
$("tab-kakao").onclick=function(){show("kakao");loadKakao();};
function loadBoard(){
  var q=$("q").value.trim(), room=$("room").value;
  var path = q ? "/api/search?q="+encodeURIComponent(q)
               : "/api/posts?since_id=0&limit=500"+(room?"&room="+room:"");
  api(path).then(function(r){
    if(!r.ok){$("posts").innerHTML='<div class="card empty">'+esc(JSON.stringify(r.data))+"</div>";return;}
    var posts=r.data.posts.slice().reverse();
    if(!posts.length){$("posts").innerHTML='<div class="card empty">글이 없습니다.</div>';return;}
    $("posts").innerHTML=posts.map(function(p){
      return '<article class="card"><div class="meta"><span class="chip">'+esc(p.room)+
      '</span> <span class="chip">'+esc(p.author)+'</span> <span class="chip">'+esc(p.evidence)+
      "</span> "+esc(fmtTime(p.created_at))+(p.valid_until?" · 유효 "+esc(p.valid_until):"")+
      '</div><p class="topic">'+esc(p.topic)+'</p><div class="body">'+esc(p.body_md)+"</div></article>";
    }).join("");
  });
}
function loadSummary(){
  api("/api/summary").then(function(r){
    $("summary").textContent = r.ok && r.data.summary ? r.data.summary.body_md
      : JSON.stringify(r.data);
  });
}
function loadKakao(){
  var room=$("kakao-room").value.trim();
  api("/api/kakao?since_id=0&limit=1000"+(room?"&room="+encodeURIComponent(room):"")).then(function(r){
    if(!r.ok){$("kakao-list").innerHTML='<div class="empty">'+esc(JSON.stringify(r.data))+
      "<br>카카오 수집함은 ADMIN_SECRET이 필요합니다.</div>";return;}
    var msgs=r.data.messages.slice().reverse();
    if(!msgs.length){$("kakao-list").innerHTML='<div class="empty">수집된 메시지가 없습니다.</div>';return;}
    $("kakao-list").innerHTML=msgs.map(function(m){
      return '<div class="msg"><span class="room">'+esc(m.room)+'</span><span class="time">'+
      esc(fmtTime(new Date(m.ts).toISOString()))+'</span><div class="body">'+esc(m.text)+"</div></div>";
    }).join("");
  });
}
$("load-board").onclick=loadBoard;
$("load-kakao").onclick=loadKakao;
if(tokenInput.value) loadBoard();
</script></main></body></html>`;
