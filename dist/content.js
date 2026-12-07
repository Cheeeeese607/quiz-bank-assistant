"use strict";(()=>{var v="quiz_assistant_settings",G="quiz_assistant_live_result",y={enabled:!0,triggerMode:"overlay",minSelectionLength:2,overlayPosition:"cursor",maxResults:5,minScore:35,disabledDomains:[]};var ie="quiz-quick-window";function d(){try{return typeof chrome<"u"&&!!chrome.runtime?.id}catch{return!1}}function q(n){return/extension context invalidated|context invalidated/i.test(n)}var P=class{port=null;pending=new Map;settings={...y};seq=0;destroyed=!1;onSettingsChangedCb;onInvalidatedCb;onStorageChangedListener;liveSnapshotListeners=new Map;constructor(e){this.onSettingsChangedCb=e.onSettingsChanged,this.onInvalidatedCb=e.onInvalidated,this.onStorageChangedListener=(t,i)=>{if(this.destroyed||!d()){this.handleInvalidated();return}if(i!=="local")return;let s=t[v];s?.newValue&&(this.settings={...y,...s.newValue},this.onSettingsChangedCb(this.settings));let o=t[G];if(o?.newValue){let r=o.newValue;if(r.requestId){let a=this.liveSnapshotListeners.get(r.requestId);a&&a(r)}}};try{chrome.storage?.onChanged?.addListener(this.onStorageChangedListener)}catch{}this.loadSettingsInitial()}getSettings(){return this.settings}applyRemoteSettings(e){this.settings={...y,...e}}handleInvalidated(){this.destroyed||(this.destroy(),this.onInvalidatedCb())}async loadSettingsInitial(){if(this.destroyed||!d()){this.handleInvalidated();return}try{let t=await chrome.storage?.local?.get(v);if(t&&t[v]){this.settings={...y,...t[v]},this.onSettingsChangedCb(this.settings);return}}catch(t){if(q(String(t))||!d()){this.handleInvalidated();return}}let e=await this.sendOneShot({type:"GET_SETTINGS"});e.status==="ok"&&e.data.ok&&e.data.settings&&(this.settings={...y,...e.data.settings},this.onSettingsChangedCb(this.settings))}ensurePort(){if(this.destroyed||!d())return this.handleInvalidated(),null;if(this.port)return this.port;try{let e=chrome.runtime.connect({name:ie});return e.onMessage.addListener(t=>{let i=t;if(!i||!i.requestId)return;let s=this.pending.get(i.requestId);s&&(this.pending.delete(i.requestId),window.clearTimeout(s.timer),s.resolve(i))}),e.onDisconnect.addListener(()=>{let t=chrome.runtime?.lastError?.message??"";if(this.port=null,!d()||q(t)){this.rejectAllPending("invalidated"),this.handleInvalidated();return}this.rejectAllPending(t||"\u8FDE\u63A5\u5DF2\u65AD\u5F00")}),this.port=e,e}catch(e){let t=e instanceof Error?e.message:String(e);return(q(t)||!d())&&this.handleInvalidated(),this.port=null,null}}rejectAllPending(e){for(let[t,i]of this.pending.entries())window.clearTimeout(i.timer),i.resolve(null,e),this.pending.delete(t)}sendViaPort(e,t=2600){if(this.destroyed||!d())return this.handleInvalidated(),Promise.resolve(null);let i=this.ensurePort();return i?new Promise(s=>{let o=window.setTimeout(()=>{this.pending.delete(e.requestId),s(null)},t);this.pending.set(e.requestId,{resolve:r=>s(r),timer:o});try{i.postMessage(e)}catch{this.pending.delete(e.requestId),window.clearTimeout(o),this.port=null,s(null)}}):Promise.resolve(null)}sendOneShot(e){return this.destroyed||!d()?(this.handleInvalidated(),Promise.resolve({status:"invalidated"})):new Promise(t=>{try{chrome.runtime.sendMessage(e,i=>{if(!d()){this.handleInvalidated(),t({status:"invalidated"});return}let s=chrome.runtime.lastError;if(s){let o=s.message??"\u540E\u53F0\u901A\u4FE1\u9519\u8BEF";if(q(o)){this.handleInvalidated(),t({status:"invalidated"});return}t({status:"error",error:o});return}if(i==null){t({status:"error",error:"\u6269\u5C55\u540E\u53F0\u672A\u8FD4\u56DE\u54CD\u5E94"});return}t({status:"ok",data:i})})}catch(i){let s=i instanceof Error?i.message:String(i);if(q(s)||!d()){this.handleInvalidated(),t({status:"invalidated"});return}t({status:"error",error:s})}})}async search(e,t,i){if(this.destroyed||!d())return this.handleInvalidated(),{status:"invalidated"};let s=`req_${Date.now()}_${++this.seq}`,o=null;this.liveSnapshotListeners.set(s,r=>{o=r.response});try{let r=t?{type:"PORT_SEARCH",requestId:s,query:e,syncLive:!0}:{type:"PORT_RELAY_IFRAME",requestId:s,query:e,rect:i},a=await this.sendViaPort(r,2200);if(this.destroyed||!d())return{status:"invalidated"};if(a){if(a.type==="PORT_SEARCH_RESULT")return a.ok&&a.response?{status:"ok",response:a.response}:{status:"error",error:a.error??"\u68C0\u7D22\u5931\u8D25"};if(a.type==="PORT_RELAY_RESULT")return a.ok&&a.response?{status:"ok",response:a.response,relayedToTop:a.relayedToTop}:{status:"error",error:a.error??"\u8DE8\u6846\u67B6\u68C0\u7D22\u5931\u8D25"}}if(o)return{status:"ok",response:o};let p=t?{type:"SEARCH_QUERY",query:e,syncLive:!0}:{type:"RELAY_IFRAME_SELECTION",query:e,rect:i},c=await this.sendOneShot(p);if(c.status==="error"&&!this.destroyed&&d()){if(await new Promise(b=>window.setTimeout(b,150)),o)return{status:"ok",response:o};c=await this.sendOneShot(p)}return c.status==="invalidated"?{status:"invalidated"}:c.status==="error"?o?{status:"ok",response:o}:{status:"error",error:c.error}:!c.data.ok||!c.data.response?{status:"error",error:c.data.error??"\u540E\u53F0\u8FD4\u56DE\u7A7A\u6570\u636E"}:{status:"ok",response:c.data.response,relayedToTop:c.data.relayedToTop}}finally{this.liveSnapshotListeners.delete(s)}}async openLocate(e){if(this.destroyed||!d())return;if((await this.sendOneShot({type:"OPEN_LOCATE_VIEW",target:e})).status==="error"){let i=`loc_${Date.now()}_${++this.seq}`;this.sendViaPort({type:"PORT_OPEN_LOCATE",requestId:i,target:e})}}async updateSettings(e){if(this.destroyed||!d())return;let t={...this.settings,...e};this.settings=t,this.onSettingsChangedCb(t);try{await chrome.storage?.local?.set({[v]:t})}catch{}let i=`set_${Date.now()}_${++this.seq}`;await this.sendViaPort({type:"PORT_UPDATE_SETTINGS",requestId:i,patch:e})||await this.sendOneShot({type:"UPDATE_SETTINGS",patch:e})}destroy(){if(!this.destroyed){this.destroyed=!0,this.liveSnapshotListeners.clear();for(let[e,t]of this.pending.entries())window.clearTimeout(t.timer),t.resolve(null),this.pending.delete(e);if(this.port){try{this.port.disconnect()}catch{}this.port=null}try{chrome.storage?.onChanged?.removeListener(this.onStorageChangedListener)}catch{}}}};var Q=`:host {
  all: initial;
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  z-index: 2147483647;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}

.qw-card {
  position: fixed;
  width: 404px;
  max-width: calc(100vw - 24px);
  max-height: min(540px, calc(100vh - 24px));
  display: flex;
  flex-direction: column;
  background: #ffffff;
  color: #0f172a;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  box-shadow: 0 20px 44px -10px rgba(15, 23, 42, 0.28), 0 4px 14px -4px rgba(15, 23, 42, 0.12);
  pointer-events: auto;
  overflow: hidden;
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
  animation: qw-pop 0.12s ease-out;
}

.qw-card.is-compact {
  width: auto;
  min-width: 240px;
  max-width: min(360px, calc(100vw - 24px));
}

@keyframes qw-pop {
  from {
    opacity: 0;
    transform: translateY(4px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

.qw-card * {
  box-sizing: border-box;
}

.qw-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 11px;
  background: linear-gradient(135deg, #1e3a8a 0%, #3730a3 100%);
  color: #f8fafc;
  cursor: move;
  user-select: none;
}

.qw-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.qw-title {
  font-weight: 700;
  font-size: 12.5px;
  white-space: nowrap;
}

.qw-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.qw-badge-exact {
  background: #10b981;
  color: #ffffff;
}

.qw-badge-high {
  background: #e0e7ff;
  color: #312e81;
}

.qw-badge-fuzzy {
  background: #fef3c7;
  color: #92400e;
}

.qw-badge-err {
  background: #fee2e2;
  color: #991b1b;
}

.qw-latency {
  font-size: 11px;
  color: #cbd5e1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.qw-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.qw-icon-btn {
  appearance: none;
  border: none;
  background: rgba(255, 255, 255, 0.14);
  color: #f8fafc;
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11.5px;
  font-weight: 600;
  transition: background 0.12s;
}

.qw-icon-btn:hover {
  background: rgba(255, 255, 255, 0.28);
}

.qw-icon-btn.active {
  background: #10b981;
  color: #ffffff;
}

.qw-search-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 11px;
  background: #f1f5f9;
  border-bottom: 1px solid #e2e8f0;
}

.qw-search-input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12.5px;
  outline: none;
}

.qw-search-input:focus {
  border-color: #4f46e5;
}

.qw-body {
  padding: 11px 12px;
  overflow-y: auto;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.qw-compact-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  background: #ecfdf5;
}

.qw-compact-ans {
  font-size: 14px;
  font-weight: 700;
  color: #064e3b;
  word-break: break-word;
}

.qw-answer-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  border-left: 4px solid #10b981;
  border-radius: 8px;
}

.qw-answer-main {
  min-width: 0;
  flex: 1;
}

.qw-answer-label {
  font-size: 10.5px;
  font-weight: 700;
  color: #047857;
  margin-bottom: 1px;
}

.qw-answer-value {
  font-size: 15px;
  font-weight: 700;
  color: #064e3b;
  word-break: break-word;
}

.qw-copy-btn {
  appearance: none;
  border: 1px solid #6ee7b7;
  background: #ffffff;
  color: #047857;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.qw-copy-btn:hover {
  background: #d1fae5;
}

.qw-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 11.5px;
  color: #475569;
}

.qw-meta-tag {
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  border-radius: 5px;
  padding: 1px 6px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qw-content-box {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 9px 11px;
  font-size: 13px;
  line-height: 1.62;
  color: #1e293b;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
}

.qw-hl {
  background: #fde68a;
  color: #78350f;
  padding: 0 2px;
  border-radius: 3px;
  font-weight: 600;
}

.qw-empty {
  padding: 14px 6px;
  text-align: center;
  color: #64748b;
}

.qw-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: #334155;
  margin-bottom: 6px;
}

.qw-empty-query {
  font-size: 12px;
  background: #f1f5f9;
  padding: 6px 8px;
  border-radius: 6px;
  color: #475569;
  word-break: break-word;
  max-height: 60px;
  overflow: hidden;
}

.qw-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: #f8fafc;
  border-top: 1px solid #e2e8f0;
}

.qw-pager {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #475569;
  font-variant-numeric: tabular-nums;
}

.qw-btn-sm {
  appearance: none;
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  cursor: pointer;
}

.qw-btn-sm:hover:not(:disabled) {
  background: #f1f5f9;
}

.qw-btn-sm:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.qw-actions-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.qw-btn-primary {
  appearance: none;
  border: none;
  background: #4f46e5;
  color: #ffffff;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.qw-btn-primary:hover {
  background: #4338ca;
}

.qw-btn-ghost {
  appearance: none;
  border: none;
  background: transparent;
  color: #64748b;
  font-size: 11.5px;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
}

.qw-btn-ghost:hover {
  background: #e2e8f0;
  color: #0f172a;
}
`;var B="quiz-quick-window-root",V="quiz-assistant-shadow-host";function h(n){return n.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;")}function re(n,e){if(!e||e.length===0)return h(n);let t=[...e].filter(o=>o.start>=0&&o.end>o.start&&o.start<n.length).sort((o,r)=>o.start-r.start);if(t.length===0)return h(n);let i="",s=0;for(let o of t){let r=Math.max(s,o.start),a=Math.min(n.length,o.end);r>s&&(i+=h(n.slice(s,r))),a>r&&(i+=`<mark class="qw-hl">${h(n.slice(r,a))}</mark>`),s=Math.max(s,a)}return s<n.length&&(i+=h(n.slice(s))),i}function oe(n){let{chunk:e}=n,t=[e.docName];return e.sheetName&&t.push(`\u5DE5\u4F5C\u8868 ${e.sheetName}`),e.pageNumber&&t.push(`\u7B2C ${e.pageNumber} \u9875`),e.rowNumber?t.push(`\u7B2C ${e.rowNumber} \u884C`):e.lineStart&&t.push(`\u7B2C ${e.lineStart} \u884C`),e.questionNumber?t.push(`\u7B2C ${e.questionNumber} \u9898`):t.push(`\u7247\u6BB5 #${e.index+1}/${e.totalInDoc}`),t.join(" \xB7 ")}var C=class{host=null;shadow=null;cardEl=null;mode="result";currentResponse=null;errorMessage="";lastQuery="";activeIdx=0;pinned=!1;compact=!1;searchBarOpen=!1;customPos=null;lastRect;lastPositionMode="cursor";ownerId=`qw_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;callbacks;legacyObserver=null;constructor(e){this.callbacks=e,this.purgeLegacyHosts(),this.startLegacyObserver()}purgeLegacyHosts(){document.querySelectorAll(`#${V}`).forEach(e=>e.remove())}startLegacyObserver(){typeof MutationObserver>"u"||(this.legacyObserver=new MutationObserver(e=>{for(let t of e)t.addedNodes.forEach(i=>{i instanceof Element&&i.id===V&&i.remove()})}),document.documentElement&&this.legacyObserver.observe(document.documentElement,{childList:!0}),document.body&&this.legacyObserver.observe(document.body,{childList:!0}))}isVisible(){return!!(this.cardEl&&this.host?.isConnected)}isEventInside(e){if(!this.host)return!1;if(typeof e.composedPath=="function"&&e.composedPath().includes(this.host))return!0;let t=e.target;return t instanceof Node&&(t===this.host||this.host.contains(t))}isNodeInside(e){return!this.host||!e?!1:e===this.host||this.host.contains(e)}hide(e=!1){this.pinned&&!e||this.cardEl&&(this.cardEl.remove(),this.cardEl=null)}destroy(){this.legacyObserver&&(this.legacyObserver.disconnect(),this.legacyObserver=null),this.pinned=!1,this.hide(!0),this.host&&(this.host.dataset.owner===this.ownerId&&this.host.remove(),this.host=null,this.shadow=null)}ensureShadowRoot(){if(this.host&&this.host.isConnected&&this.shadow)return this.shadow;this.purgeLegacyHosts(),document.getElementById(B)?.remove();let e=document.createElement("div");e.id=B,e.dataset.owner=this.ownerId;let t=e.attachShadow({mode:"open"}),i=document.createElement("style");return i.textContent=Q,t.appendChild(i),(document.documentElement||document.body).appendChild(e),this.host=e,this.shadow=t,t}ensureCard(){let e=this.ensureShadowRoot();return(!this.cardEl||!this.cardEl.isConnected)&&(this.cardEl=document.createElement("div"),this.cardEl.className="qw-card",e.appendChild(this.cardEl)),this.cardEl}showResult(e,t,i){this.mode="result",this.currentResponse=e,this.lastQuery=e.query,this.activeIdx=0,this.lastRect=t,this.lastPositionMode=i,this.ensureCard(),this.render(),this.positionCard(t,i)}showError(e,t,i,s){this.mode="error",this.errorMessage=e,this.lastQuery=t,this.lastRect=i,this.lastPositionMode=s,this.ensureCard(),this.render(),this.positionCard(i,s)}positionCard(e,t){let i=this.cardEl;if(!i)return;if(this.pinned&&this.customPos){this.applyClampedPos(this.customPos.left,this.customPos.top);return}let s=window.innerWidth,o=window.innerHeight,r=i.offsetWidth||Math.min(404,s-24),a=Math.min(i.offsetHeight||280,o-24);if(t==="bottom-right"){this.applyClampedPos(s-r-16,o-a-16);return}if(t==="top-right"){this.applyClampedPos(s-r-16,16);return}if(!e||e.width===0&&e.height===0&&e.left===0&&e.top===0){this.applyClampedPos(s-r-16,20);return}let p=e.left,c=e.bottom+10;c+a>o-12&&e.top-a-10>=12&&(c=e.top-a-10),this.applyClampedPos(p,c)}applyClampedPos(e,t){let i=this.cardEl;if(!i)return;let s=window.innerWidth,o=window.innerHeight,r=i.offsetWidth||Math.min(404,s-24),a=i.offsetHeight||240,p=Math.max(12,Math.min(e,s-r-12)),c=Math.max(12,Math.min(t,o-a-12));i.style.left=`${Math.round(p)}px`,i.style.top=`${Math.round(c)}px`}render(){let e=this.cardEl;if(!e)return;if(e.classList.toggle("is-compact",this.compact&&this.mode==="result"),this.mode==="error"){e.innerHTML=`
        <div class="qw-header" id="qw-drag-handle">
          <div class="qw-header-left">
            <span class="qw-title">\u77E5\u8BC6\u7ADE\u8D5B\u5C0F\u52A9\u624B</span>
            <span class="qw-badge qw-badge-err">\u8FDE\u63A5\u5F02\u5E38</span>
          </div>
          <div class="qw-header-actions">
            <button class="qw-icon-btn" id="qw-close-btn" title="\u5173\u95ED (Esc)">\u2715</button>
          </div>
        </div>
        <div class="qw-body">
          <div class="qw-empty">
            <div class="qw-empty-title">${h(this.errorMessage)}</div>
            ${this.lastQuery?`<div class="qw-empty-query">\u9009\u4E2D\u6587\u672C\uFF1A${h(this.lastQuery.slice(0,120))}</div>`:""}
          </div>
        </div>
        <div class="qw-footer">
          <div class="qw-pager">
            <button class="qw-btn-sm" id="qw-retry-btn">\u91CD\u8BD5\u8FDE\u63A5</button>
          </div>
          <div class="qw-actions-right">
            <button class="qw-btn-primary" id="qw-open-panel-btn">\u6253\u5F00\u4FA7\u8FB9\u680F</button>
          </div>
        </div>
      `,this.bindEvents();return}let t=this.currentResponse;if(!t)return;let i=t.matches,s=i[this.activeIdx],o="qw-badge-fuzzy",r="\u65E0\u5339\u914D";s&&(s.matchLevel==="exact"?(o="qw-badge-exact",r=`${s.score}% \u7CBE\u51C6`):s.matchLevel==="high"?(o="qw-badge-high",r=`${s.score}% \u9AD8\u5339\u914D`):(o="qw-badge-fuzzy",r=`${s.score}% \u6A21\u7CCA`));let a=`
      <div class="qw-header" id="qw-drag-handle">
        <div class="qw-header-left">
          <span class="qw-title">\u9898\u5E93\u52A9\u624B</span>
          <span class="qw-badge ${o}">${r}</span>
          <span class="qw-latency">${t.elapsedMs.toFixed(1)} ms</span>
        </div>
        <div class="qw-header-actions">
          <button class="qw-icon-btn ${this.searchBarOpen?"active":""}" id="qw-search-toggle-btn" title="\u624B\u52A8\u6539\u8BCD\u68C0\u7D22">\u641C</button>
          <button class="qw-icon-btn ${this.compact?"active":""}" id="qw-compact-btn" title="${this.compact?"\u5C55\u5F00\u8BE6\u60C5":"\u7CBE\u7B80\u6A21\u5F0F"}">${this.compact?"\u5C55\u5F00":"\u7CBE\u7B80"}</button>
          <button class="qw-icon-btn ${this.pinned?"active":""}" id="qw-pin-btn" title="${this.pinned?"\u53D6\u6D88\u56FA\u5B9A":"\u56FA\u5B9A\u4F4D\u7F6E"}">\u{1F4CC}</button>
          <button class="qw-icon-btn" id="qw-close-btn" title="\u5173\u95ED (Esc)">\u2715</button>
        </div>
      </div>
    `,p=this.searchBarOpen?`
        <div class="qw-search-bar">
          <input type="text" class="qw-search-input" id="qw-mini-input" value="${h(this.lastQuery)}" placeholder="\u8F93\u5165\u5173\u952E\u8BCD\u6309\u56DE\u8F66\u68C0\u7D22..." />
          <button class="qw-btn-primary" id="qw-mini-go">\u68C0\u7D22</button>
        </div>
      `:"";if(this.compact&&s){let m=s.chunk.answer?`\u7B54\u6848\uFF1A${h(s.chunk.answer)}`:h(s.chunk.stem.slice(0,36));e.innerHTML=`
        ${a}
        ${p}
        <div class="qw-compact-pill">
          <div class="qw-compact-ans">${m}</div>
          <div class="qw-actions-right">
            ${s.chunk.answer?'<button class="qw-copy-btn" id="qw-copy-ans-btn">\u590D\u5236</button>':""}
            <button class="qw-btn-primary" id="qw-locate-btn">\u539F\u6587</button>
          </div>
        </div>
      `,this.bindEvents(s);return}let c="";if(!s)c=`
        <div class="qw-body">
          <div class="qw-empty">
            <div class="qw-empty-title">${t.totalIndexedChunks===0?"\u5F53\u524D\u9898\u5E93\u4E3A\u7A7A\u6216\u672A\u542F\u7528\u6587\u4EF6\uFF0C\u8BF7\u70B9\u51FB\u6253\u5F00\u4FA7\u8FB9\u680F\u5BFC\u5165\u9898\u5E93\u3002":`\u5DF2\u5728 ${t.totalIndexedChunks} \u4E2A\u9898\u5757\u4E2D\u68C0\u7D22\uFF0C\u672A\u627E\u5230\u9AD8\u5339\u914D\u9898\u76EE\u3002`}</div>
            <div class="qw-empty-query">\u9009\u4E2D\u6587\u672C\uFF1A${h(t.query.slice(0,140))}</div>
          </div>
        </div>
      `;else{let{chunk:m}=s,I=m.answer?`
          <div class="qw-answer-box">
            <div class="qw-answer-main">
              <div class="qw-answer-label">\u53C2\u8003\u7B54\u6848</div>
              <div class="qw-answer-value">${h(m.answer)}</div>
            </div>
            <button class="qw-copy-btn" id="qw-copy-ans-btn">\u590D\u5236\u7B54\u6848</button>
          </div>
        `:"",E=[`<span class="qw-meta-tag">${h(oe(s))}</span>`];m.questionType&&E.push(`<span class="qw-meta-tag">${h(m.questionType)}</span>`);let k=re(m.rawText,s.highlights);c=`
        <div class="qw-body">
          ${I}
          <div class="qw-meta-row">${E.join("")}</div>
          <div class="qw-content-box">${k}</div>
        </div>
      `}let b=window.location.hostname,L=s?`
        <div class="qw-footer">
          <div class="qw-pager">
            <button class="qw-btn-sm" id="qw-prev-btn" ${this.activeIdx<=0?"disabled":""}>\u2039</button>
            <span>${this.activeIdx+1} / ${i.length}</span>
            <button class="qw-btn-sm" id="qw-next-btn" ${this.activeIdx>=i.length-1?"disabled":""}>\u203A</button>
          </div>
          <div class="qw-actions-right">
            ${b?`<button class="qw-btn-ghost" id="qw-pause-site-btn" title="\u5728 ${h(b)} \u6682\u505C\u5212\u8BCD">\u6682\u505C\u672C\u7AD9</button>`:""}
            <button class="qw-btn-primary" id="qw-locate-btn">\u5B9A\u4F4D\u539F\u6587</button>
          </div>
        </div>
      `:`
        <div class="qw-footer">
          <div class="qw-pager">0 \u6761\u5339\u914D</div>
          <div class="qw-actions-right">
            <button class="qw-btn-primary" id="qw-open-panel-btn">\u6253\u5F00\u4FA7\u8FB9\u680F</button>
          </div>
        </div>
      `;e.innerHTML=`${a}${p}${c}${L}`,this.bindEvents(s)}bindEvents(e){let t=this.cardEl;if(!t)return;t.querySelector("#qw-close-btn")?.addEventListener("click",()=>{this.pinned=!1,this.hide(!0)}),t.querySelector("#qw-pin-btn")?.addEventListener("click",()=>{if(this.pinned=!this.pinned,this.pinned){let r=t.getBoundingClientRect();this.customPos={left:r.left,top:r.top}}else this.customPos=null;this.render()}),t.querySelector("#qw-compact-btn")?.addEventListener("click",()=>{this.compact=!this.compact,this.render(),this.positionCard(this.lastRect,this.lastPositionMode)}),t.querySelector("#qw-search-toggle-btn")?.addEventListener("click",()=>{if(this.searchBarOpen=!this.searchBarOpen,this.render(),this.searchBarOpen){let r=t.querySelector("#qw-mini-input");r?.focus(),r?.select()}});let i=t.querySelector("#qw-mini-input"),s=()=>{let r=i?.value.trim();r&&this.callbacks.onSearchQuery(r)};i?.addEventListener("keydown",r=>{r.stopPropagation(),r.key==="Enter"&&s()}),t.querySelector("#qw-mini-go")?.addEventListener("click",s),t.querySelector("#qw-prev-btn")?.addEventListener("click",()=>{this.activeIdx>0&&(this.activeIdx--,this.render())}),t.querySelector("#qw-next-btn")?.addEventListener("click",()=>{this.currentResponse&&this.activeIdx<this.currentResponse.matches.length-1&&(this.activeIdx++,this.render())}),t.querySelector("#qw-copy-ans-btn")?.addEventListener("click",async r=>{if(!e?.chunk.answer)return;let a=r.currentTarget,p=a.textContent??"\u590D\u5236\u7B54\u6848";try{await navigator.clipboard.writeText(e.chunk.answer),a.textContent="\u5DF2\u590D\u5236 \u2713",setTimeout(()=>{a.textContent=p},1200)}catch{a.textContent="\u590D\u5236\u5931\u8D25"}}),t.querySelector("#qw-locate-btn")?.addEventListener("click",()=>{e&&this.currentResponse&&this.callbacks.onLocate(e,this.currentResponse.query)}),t.querySelector("#qw-open-panel-btn")?.addEventListener("click",()=>{this.callbacks.onOpenSidePanel(this.lastQuery)}),t.querySelector("#qw-retry-btn")?.addEventListener("click",()=>{this.callbacks.onRetryLast()}),t.querySelector("#qw-pause-site-btn")?.addEventListener("click",()=>{let r=window.location.hostname;r&&(this.pinned=!1,this.hide(!0),this.callbacks.onPauseDomain(r))});let o=t.querySelector("#qw-drag-handle");o&&o.addEventListener("mousedown",r=>{if(r.target?.closest("button"))return;r.preventDefault();let p=t.getBoundingClientRect(),c=r.clientX-p.left,b=r.clientY-p.top,L=I=>{let E=I.clientX-c,k=I.clientY-b;this.customPos={left:E,top:k},this.applyClampedPos(E,k)},m=()=>{window.removeEventListener("mousemove",L),window.removeEventListener("mouseup",m)};window.addEventListener("mousemove",L),window.addEventListener("mouseup",m)})}};var K=`qa_${Date.now()}_${Math.random().toString(36).slice(2,8)}`,Y="__quiz_assistant_supersede__",D="__QUIZ_ASSISTANT_CLEANUP__",w=null,_="",W=0,H,R=!1,x=0,S=0,f=!1;function j(){try{return window.self===window.top}catch{return!1}}var u,l,g=()=>{};function z(){let n=u.getSettings();if(!n.enabled)return!1;let e=window.location.hostname;return!(e&&n.disabledDomains.includes(e))}function M(){if(!(x<=0&&S<=0))return{left:x,top:S,right:x,bottom:S,width:1,height:1}}function ae(n=document){let e=n.activeElement;for(;e&&e.shadowRoot&&e.shadowRoot.activeElement;){if(l.isNodeInside(e))return null;e=e.shadowRoot.activeElement}return e}function de(n){if(n instanceof HTMLTextAreaElement||n instanceof HTMLInputElement){let e=n.selectionStart,t=n.selectionEnd;if(e!==null&&t!==null&&t>e){let i=n.value.slice(e,t).trim();if(i){let s=n.getBoundingClientRect(),o=M()??(s.width>0||s.height>0?{left:s.left,top:s.top,right:s.right,bottom:s.bottom,width:s.width,height:s.height}:void 0);return{text:i,rect:o}}}}return null}function F(n){if(n.rangeCount>0){let e=n.getRangeAt(0).getBoundingClientRect();if(e.width>0||e.height>0)return{left:e.left,top:e.top,right:e.right,bottom:e.bottom,width:e.width,height:e.height}}return M()}function T(){let n=ae(),e=de(n);if(e)return e;let t=document.activeElement;for(;t&&t.shadowRoot;){if(l.isNodeInside(t))return null;let o=t.shadowRoot;if(typeof o.getSelection=="function"){let r=o.getSelection();if(r&&!r.isCollapsed){let a=r.toString().trim();if(a)return{text:a,rect:F(r)}}}t=t.shadowRoot.activeElement}let i=window.getSelection();if(!i||i.isCollapsed||l.isNodeInside(i.anchorNode)||l.isNodeInside(i.focusNode))return null;let s=i.toString().trim();return s?{text:s,rect:F(i)}:null}async function A(n,e,t=!1){if(f||!d()){g();return}let i=u.getSettings(),s=n.replace(/[\s\p{P}\p{S}]/gu,"").length;if(!t&&s<i.minSelectionLength)return;let o=Date.now();if(!t&&l.isVisible()&&n===_&&o-W<420)return;_=n,W=o,H=e;let r=j(),a=await u.search(n,r,e);if(a.status==="invalidated"||f){g();return}if(t||u.getSettings().triggerMode==="overlay"){if(a.status==="error"){l.showError(`\u540E\u53F0\u901A\u4FE1\u5F02\u5E38\uFF1A${a.error}`,n,e,u.getSettings().overlayPosition);return}!r&&a.relayedToTop||l.showResult(a.response,e,u.getSettings().overlayPosition)}}function $(n=70){if(f||!d()){g();return}z()&&u.getSettings().triggerMode!=="manual"&&(w!==null&&window.clearTimeout(w),w=window.setTimeout(()=>{if(w=null,f||!d()){g();return}let e=T();e&&A(e.text,e.rect,!1)},n))}l=new C({onLocate:(n,e)=>{u.openLocate({docId:n.chunk.docId,chunkId:n.chunk.id,query:e,highlights:n.highlights,timestamp:Date.now()})},onPauseDomain:n=>{let e=Array.from(new Set([...u.getSettings().disabledDomains,n]));u.updateSettings({disabledDomains:e})},onOpenSidePanel:n=>{u.openLocate({docId:"",chunkId:"",query:n,highlights:[],timestamp:Date.now()})},onSearchQuery:n=>{A(n,H,!0)},onRetryLast:()=>{_&&A(_,H,!0)}});u=new P({onSettingsChanged:n=>{(!n.enabled||window.location.hostname&&n.disabledDomains.includes(window.location.hostname))&&l.hide(!0)},onInvalidated:()=>{g()}});var O=n=>{if(f||!d()){g();return}l.isEventInside(n)||(R=!0,n instanceof MouseEvent&&(x=n.clientX,S=n.clientY),l.isVisible()&&!T()&&l.hide(!1))},N=n=>{if(f||!d()){g();return}if(l.isEventInside(n))return;R=!1,n instanceof MouseEvent&&(x=n.clientX,S=n.clientY);let e=T();l.isVisible()&&!e&&l.hide(!1),$(60)},X=n=>{if(f||!d()){g();return}l.isEventInside(n)||(R=!1,x=n.clientX,S=n.clientY,$(60))},Z=()=>{R=!1},J=()=>{if(f||!d()){g();return}R||T()&&$(180)},ee=n=>{if(f||!d()){g();return}if(!l.isEventInside(n)){if(n.key==="Escape"){l.hide(!0);return}(n.shiftKey||n.key.startsWith("Arrow")||(n.ctrlKey||n.metaKey)&&n.key.toLowerCase()==="a")&&$(100)}},te=n=>{if(f||!d()){g();return}let e=n;if(e){if(e.type==="SETTINGS_UPDATED")u.applyRemoteSettings(e.settings),z()||l.hide(!0);else if(e.type==="SHOW_OVERLAY_FROM_IFRAME"&&j())(e.force||z()&&u.getSettings().triggerMode==="overlay")&&l.showResult(e.response,M(),u.getSettings().overlayPosition);else if(e.type==="TRIGGER_MANUAL_SEARCH"){let t=T(),i=(e.query??t?.text??"").trim();i&&A(i,t?.rect??M(),!0)}}},ne=n=>{let e=n.detail;e?.instanceId&&e.instanceId!==K&&g()};g=()=>{if(!f){f=!0,w!==null&&(window.clearTimeout(w),w=null),window.removeEventListener("pointerdown",O,!0),window.removeEventListener("mousedown",O,!0),window.removeEventListener("pointerup",N,!0),window.removeEventListener("mouseup",N,!0),window.removeEventListener("dblclick",X,!0),window.removeEventListener("blur",Z,!0),document.removeEventListener("selectionchange",J,!0),document.removeEventListener("keyup",ee,!0),document.removeEventListener(Y,ne);try{chrome.runtime.onMessage.removeListener(te)}catch{}u.destroy(),l.destroy()}};var U=window;if(typeof U[D]=="function")try{U[D]()}catch{}document.dispatchEvent(new CustomEvent(Y,{detail:{instanceId:K}}));U[D]=g;window.addEventListener("pointerdown",O,!0);window.addEventListener("mousedown",O,!0);window.addEventListener("pointerup",N,!0);window.addEventListener("mouseup",N,!0);window.addEventListener("dblclick",X,!0);window.addEventListener("blur",Z,!0);document.addEventListener("selectionchange",J,!0);document.addEventListener("keyup",ee,!0);document.addEventListener(Y,ne);chrome.runtime.onMessage.addListener(te);})();
