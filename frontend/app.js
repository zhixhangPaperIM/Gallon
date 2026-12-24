const $ = (s,root=document)=>root.querySelector(s);
const $$ = (s,root=document)=>Array.from(root.querySelectorAll(s));
const root=$('#root'), modal=$('#modal');
const base=location.port==='4173'?'http://127.0.0.1:37421':'';
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const text=x=>typeof x==='string'?x:JSON.stringify(x,null,2)??'';
const show=x=>`<pre>${esc(text(x))}</pre>`;
const paths={home:'M4 11 12 4l8 7v9H4z M10 20v-6h4v6',agents:'M8 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0M2 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M10 9l-4 6m7-6 5 6M8 18h8',skills:'m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',files:'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11H3zM3 10h18',settings:'M3 7h4m4 0h10M3 17h11m4 0h3M7 7a2 2 0 1 0 4 0 2 2 0 0 0-4 0M14 17a2 2 0 1 0 4 0 2 2 0 0 0-4 0',history:'M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2',plus:'M12 5v14M5 12h14',up:'M12 20V4M5 11l7-7 7 7',next:'m9 5 7 7-7 7',down:'m6 9 6 6 6-6',close:'m6 6 12 12M18 6 6 18',back:'M20 12H4m7-7-7 7 7 7',panel:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM9 4v16',edit:'M14 5 5 14l-1 5 5-1 9-9zM16 3l5 5',paperclip:'m20 11-9 9a5 5 0 0 1-7-7L14 3a3.5 3.5 0 0 1 5 5L9 18a2 2 0 0 1-3-3l9-9',check:'m5 12 4 4 10-10',run:'M7 4v16l13-8z',terminal:'m4 6 6 6-6 6m9-1h7',globe:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m0 0h18M12 3q-8 9 0 18 8-9 0-18Z',mail:'M3 5h18v14H3zM3 6l9 7 9-7',refresh:'M4 12a8 8 0 1 1 2 5M4 5v7h7'};
const icon=k=>`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[k]}"/></svg>`;
const ib=(k,label,attr='')=>`<button type="button" class="icon" aria-label="${esc(label)}" title="${esc(label)}" ${attr}>${icon(k)}</button>`;
const views={home:'总览',agents:'Agents',history:'记录',skills:'技能',files:'文件',settings:'设置'};
let name=(localStorage.getItem('personal-agent-name')==='PaperIM'?'Gallon':localStorage.getItem('personal-agent-name'))||'Gallon',epoch=0,timer,toastTimer,draft='',attached=[],skill='',agents=[],selected=[],initialText='',mode='chat',filePath='.',route='home',docId='',busy=false;
document.title=name;
const status={pending:'待处理',running:'运行中',queued:'排队中',waiting_approval:'待审批',active:'进行中',completed:'已完成',cancelled:'已取消',failed:'失败',rejected:'已退回',submitted:'已提交',approved:'已通过',waiting_agent:'等待收件箱响应',paused:'已暂停',unknown:'未验证',offline:'连接异常',online:'近期在线'};
const protocol={process:'JSONL',http:'HTTP',local:'收件箱',codex:'Codex++'};
const label=w=>status[w.dispatch]||status[w.status]||w.status;
const time=d=>new Date(d).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const agentName=id=>id==='@user'?'我':agents.find(a=>a.id===id)?.name||id;
const collab='/collaboration', flows=collab+'/workflows', people=collab+'/agents';
const savedAgent=localStorage.getItem('gallon-model-agent')||'';
let agentChoice=savedAgent;
const errors={'Invalid Agent model ID':'请输入有效的模型 ID，例如 vendor/model-name。','Select a model from the connected Codex++ catalog':'请从本机 Codex++ 目录选择可用模型。','Failed to fetch':'本地服务未连接','Agent belongs to an active or retryable workflow':'请先结束关联任务','Reviewer must be a different Agent from the previous worker':'执行和审核需要不同的 Agent','Approval is expired or changed; request a new preview':'审批已过期，请重新获取预览。','Workflow requires approval':'请先审批协作计划'};
function reason(e){return e.message.startsWith('Selected Agent is not registered:')?'所选 Agent 尚未连接，请先在 Agents 页面连接后再试。':errors[e.message]|| (e.message.startsWith('Model is not configured')?'未配置云端模型，可先使用本地协作。':e.message)}
async function api(path,body,method=body===undefined?'GET':'POST'){
 const res=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',signal:AbortSignal.timeout(150000)});
 const data=await res.json();if(!res.ok)throw new Error(data.error||`HTTP ${res.status}`);return data;
}
function notify(msg){const n=$('#notice');clearTimeout(toastTimer);n.hidden=false;n.textContent=msg;toastTimer=setTimeout(()=>n.hidden=true,4300)}
function bind(el,fn,ev='click'){
 if(!el)return;el.addEventListener(ev,async e=>{e.preventDefault();if(el.dataset.locked)return;el.dataset.locked='1';
 try{await fn(e)}catch(err){const hint=$('.error',el.closest('dialog')||el.closest('form')||el);if(hint)hint.textContent=reason(err);else notify(reason(err))}finally{delete el.dataset.locked}});
}
function go(v,id=''){const target='#'+v+(id?'/'+encodeURIComponent(id):'');if(location.hash===target)render();else location.hash=target}
function drawNav(){for(const key of Object.keys(views))$(key==='settings'?'#foot':'#nav').insertAdjacentHTML('beforeend',`<button class="nav-item" aria-label="${views[key]}" title="${views[key]}" data-nav="${key}">${icon(key)}<span>${views[key]}</span></button>`);
 $$('[data-nav]').forEach(b=>bind(b,()=>{if(b.dataset.nav==='home'&&route==='home')$('#task-input')?.focus();else go(b.dataset.nav)}));}
function toggle(on){$('#shell').classList.toggle('wide',on);const b=$('#toggle');b.setAttribute('aria-expanded',String(on));b.title=on?'收起侧栏':'展开侧栏';b.setAttribute('aria-label',b.title);localStorage.setItem('paperim-rail',on?'1':'0')}
function dialog(title,html,focus='input'){modal.innerHTML=`<div class="row"><h2 id="modal-title">${esc(title)}</h2>${ib('close','关闭','data-close')}</div>${html}`;bind($('[data-close]',modal),()=>modal.close());if(!modal.open)modal.showModal();$(focus,modal)?.focus()}
function rename(){dialog('更换名字',`<form><input aria-label="名称" value="${esc(name)}" maxlength="24" required><button class="primary">保存</button></form>`);$('input',modal).select();bind($('form',modal),()=>{name=$('input',modal).value.trim()||'Gallon';localStorage.setItem('personal-agent-name',name);document.title=name;modal.close();render()},'submit')}
async function health(){const el=$('#health');let ok=false;try{ok=Boolean((await api('/health')).ok)}catch{}el.classList.toggle('ok',ok);el.title=ok?'本地服务已连接':'本地服务未连接';el.setAttribute('aria-label',el.title);el.innerHTML='<i></i>'+(ok?'':'离线')}
drawNav();$('#toggle').innerHTML=icon('panel');$('#new').innerHTML=icon('edit');bind($('#new'),()=>{draft='';attached=[];skill='';mode='chat';go('home')});bind($('#toggle'),()=>toggle(!$('#shell').classList.contains('wide')));toggle(localStorage.getItem('paperim-rail')==='1');bind($('#rename-trigger'),rename);bind($('#health'),()=>go('settings'));health();setInterval(()=>{if(!document.hidden)health()},20000);
function page(title,actions='',inner=''){root.innerHTML=`<section class="page"><div class="row title"><h1>${title}</h1><div class="row actions">${actions}</div></div>${inner}</section>`}
function fold(){return `<svg class="fold" viewBox="0 0 180 86" fill="none" aria-hidden="true"><path d="m3 62 64-42 31 19 37-32 42 55-51-14-27 26-31-23-22 13z" fill="#1b1b1b"/><path d="M3 62 67 20 45 63z" fill="#eee"/><path d="M45 63 67 20l31 19-29 12z" fill="#747474"/><path d="M67 20 99 74 69 51z" fill="#b3b3b3"/><path d="M67 20 98 39 99 74z" fill="#393939"/><path d="M99 74 98 39 135 7z" fill="#e7e7e7"/><path d="M99 74 135 7l-9 41z" fill="#929292"/><path d="M135 7 177 62 126 48z" fill="#515151"/></svg>`}
function attachList(){const list=$('#attachments');if(!list)return;list.innerHTML=attached.map((a,i)=>`<button type="button" data-drop="${i}" class="chip">${esc(a.name)} ${icon('close')}</button>`).join('');$$('[data-drop]').forEach(b=>bind(b,()=>{attached.splice(Number(b.dataset.drop),1);attachList()}))}
async function home(e){const [availableAgents,modelOptions]=await Promise.all([api(people),api('/conversation-model')]);if(e!==epoch)return;agents=availableAgents;
 if(agentChoice&&!availableAgents.some(a=>a.id===agentChoice)){agentChoice='';localStorage.removeItem('gallon-model-agent')}
 const chosenModel=modelOptions.options.find(option=>option.provider===modelOptions.selected.provider&&(option.model||'')===(modelOptions.selected.model||''));
 const gallonLabel=chosenModel?.available?`Gallon · ${chosenModel.supplier} · ${chosenModel.label}`:'Gallon 模型（未连接）';
 root.innerHTML=`<section class="home"><div class="center"><button class="wordmark" title="更换名字" id="home-name">${fold()}<span>${esc(name)}</span></button>
 <form class="composer" id="task-form"><div id="attachments"></div><textarea id="task-input" rows="2" aria-label="任务输入" placeholder="输入任务…" maxlength="30000">${esc(draft)}</textarea>
 <div class="row tools"><input id="file" type="file" multiple hidden>${ib('paperclip','添加文件','id="attach"')}<button type="button" class="quiet" id="choose-skill" title="选择技能" aria-label="选择技能">${icon('skills')}<span>${esc(skill ? (catalog[skill.replace(/^skill\./,'')]?.[0]||skill.replace(/^skill\./,'')) : '')}</span></button><label class="agent-choice" ${mode==='team'?'hidden':''}><span>执行 Agent</span><select id="agent-choice" aria-label="选择执行 Agent"><option value="">${esc(gallonLabel)}</option>${availableAgents.map(agent=>`<option value="${esc(agent.id)}">${esc(agent.name)} · ${esc(protocol[agent.protocol]||'Agent')}</option>`).join('')}</select></label><button type="button" class="quiet" id="quick-model" aria-label="选择 Agent 模型" hidden></button><div class="right"><label class="route-mode">${icon(mode==='chat'?'plus':'agents')}<select id="route-mode" aria-label="选择执行模式"><option value="chat">对话</option><option value="team">协作</option></select>${icon('down')}</label><button class="send" aria-label="开始执行">${icon('up')}</button></div></div></form>
 <div class="row shortcuts"><button id="quick-agents">${icon('agents')}多 Agent 协作</button><button id="quick-files">${icon('files')}工作区</button></div></div></section>`;
 const input=$('#task-input');bind($('#home-name'),rename);attachList();input.oninput=()=>{draft=input.value;input.style.height='auto';input.style.height=Math.min(input.scrollHeight,230)+'px'};input.oninput();
 input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('#task-form').requestSubmit()}};
 bind($('#quick-agents'),()=>{initialText=draft;go('agents')});bind($('#quick-files'),()=>go('files'));bind($('#choose-skill'),()=>go('skills'));
 const routeMode=$('#route-mode'),choose=$('#agent-choice'),quick=$('#quick-model');
 const updateChoice=()=>{
   const agent=agents.find(a=>a.id===agentChoice);
   $('.agent-choice').hidden=mode==='team';quick.hidden=mode==='team'||!agent;
   if(agent){quick.title=agentModelName(agent);quick.innerHTML='<span>模型 · '+esc(quick.title)+'</span>'+icon('down')}
 };
 routeMode.value=mode;choose.value=agentChoice;updateChoice();
 routeMode.onchange=()=>{mode=routeMode.value;updateChoice()};
 choose.onchange=()=>{agentChoice=choose.value;localStorage.setItem('gallon-model-agent',agentChoice);updateChoice()};
 bind(quick,()=>editAgentModel(agents.find(a=>a.id===agentChoice),modelOptions));
 bind($('#attach'),()=>$('#file').click());bind($('#file'),async()=>{for(const f of $('#file').files){if(f.size>60000||attached.length>=4)throw new Error('最多 4 个文本文件，每个不超过 60 KB');const content=await f.text();if(/[\x00\ufffd]/.test(content))throw new Error('请选择 UTF-8 文本文件');attached.push({name:f.name,content});attachList()}},'change');
 bind($('#task-form'),async()=>{if(!draft.trim())return input.focus();const instruction=[draft.trim(),...attached.map(a=>`[${a.name}]\n${a.content}`)].join('\n\n');if(mode==='team'){initialText=instruction;go('agents');return}
 const send=async()=>{if(agentChoice){const available=await api(people);if(!available.some(a=>a.id===agentChoice))throw new Error('Selected Agent is not registered: '+agentChoice);const workflow=await api(flows,{instruction,stages:[{agentId:agentChoice,role:'worker',...(skill?{input:{skillId:skill}}:{})}]});draft='';attached=[];skill='';try{await api(`${flows}/${workflow.id}/start`,{})}finally{go('flow',workflow.id)}return}
 const job=await api('/tasks?async=1',{instruction,...(skill?{skills:[skill]}:{})});draft='';attached=[];skill='';go('task',job.id)};
 if(attached.length||skill){const selectedName=availableAgents.find(agent=>agent.id===agentChoice)?.name||gallonLabel;dialog('确认发送',`<p>${esc([selectedName,skill,...attached.map(a=>a.name)].filter(Boolean).join(' · '))}</p><button id="share" class="primary">发送</button>`,'#share');bind($('#share'),async()=>{await send();modal.close()})}else await send()},'submit')}
function agentModelName(agent){
  return agent.model || (agent.protocol==='codex' ? (agent.model===''?'CLI 默认':'跟随 Gallon') : '由接收端决定');
}
function agentModelFields(){
  return `<div class="agent-model-fields">
    <label>Agent 模型<select id="agent-model" aria-label="选择 Agent 模型"></select></label>
    <label id="custom-model" hidden>模型 ID<input id="agent-model-id" maxlength="200" placeholder="输入接收端支持的模型 ID" autocomplete="off"></label>
    <small id="model-hint" role="status"></small>
  </div>`;
}
function setupAgentModel(protocol, current, catalog){
  const select=$('#agent-model',modal), field=$('#agent-model-id',modal), custom=$('#custom-model',modal), hint=$('#model-hint',modal);
  let kind=protocol, options=catalog;
  function describe(){
    const manual=select.value==='@custom';
    custom.hidden=!manual;field.required=manual;field.disabled=!manual;
    const cli=kind==='codex';
    let msg=cli ? (select.value==='@inherit'?'对话模型为 Codex++ 时跟随它，否则使用 CLI 默认模型。':'由本机 Codex++ CLI 执行。') : '仅传递模型 ID，是否采用由接收端决定。';
    if(!options)msg+=' 正在加载模型…';
    else if(cli&&!options.available.codexCli)msg+=' Codex++ 目录暂不可用。';
    else if(!cli&&!options.options.some(o=>o.available&&o.model))msg+=' 目录暂不可用，可手动填写。';
    hint.textContent=msg;
  }
  function draw(value){
    const cli=kind==='codex';
    select.replaceChildren(new Option(cli?'跟随 Gallon':'由接收端决定','@inherit'));
    select.add(new Option(cli?'Codex++ CLI 默认模型':'自定义模型 ID…',cli?'@default':'@custom'));
    const groups=new Map(), ids=new Set();
    for(const item of options?.options||[]){
      if(!item.available||!item.model||(cli&&item.provider!=='codex-cli')||ids.has(item.model))continue;
      ids.add(item.model);
      const groupName=item.provider==='magpie'?`Magpie · ${item.supplier}`:item.supplier;
      if(!groups.has(groupName)){
        const group=document.createElement('optgroup');group.label=groupName;groups.set(groupName,group);select.append(group);
      }
      const label=item.label.replace(/[\u200b-\u200f\ufeff]/g,'').trim();
      groups.get(groupName).append(new Option(label.toLowerCase()===item.model.toLowerCase()?item.model:`${label} · ${item.model}`,item.model));
    }
    if(value&&!value.startsWith('@')&&!ids.has(value))select.add(new Option(`${value}（已保存）`,value));
    select.value=value;describe();
  }
  select.onchange=()=>{describe();if(!custom.hidden)field.focus()};
  draw(current==null?'@inherit':current||'@default');
  if(!catalog)api('/conversation-model').catch(()=>({available:{},options:[]})).then(data=>{
    if(!select.isConnected)return;
    options=data;draw(select.value);
  });
  return {
    changeProtocol(next){kind=next;field.value='';draw('@inherit')},
    value(){
      if(select.value==='@inherit')return null;
      if(select.value==='@default')return '';
      return select.value==='@custom'?field.value.trim():select.value;
    }
  };
}
function editAgentModel(agent,catalog){
  dialog(`选择模型 · ${agent.name}`,`<form id="edit-agent-model">${agentModelFields()}
    <small>保存后仅对新任务生效。</small><p class="error" role="alert"></p>
    <div class="row"><button class="primary" type="submit">保存模型</button></div></form>`,'#agent-model');
  const picker=setupAgentModel(agent.protocol,agent.model,catalog);
  bind($('#edit-agent-model'),async()=>{
    const value=picker.value();
    if(value!==(agent.model??null))await api(`${people}/${encodeURIComponent(agent.id)}/model`,{model:value});
    modal.close();notify('已保存 '+agent.name+' 的模型');await render();
  },'submit');
}
function connect(){dialog('连接 Agent',`<form id="agent-form"><label>名称<input id="agent-name" required maxlength="60" placeholder="例如：校对"></label><label>方式<select id="agent-protocol"><option value="http">HTTP / JSON</option><option value="process">JSONL 子进程</option><option value="codex">Codex++ 本地 CLI</option><option value="local">本地收件箱</option></select></label><label id="endpoint-label"><span>调用地址</span><input id="agent-endpoint" required placeholder="http://127.0.0.1:8000/invoke"></label><label id="args-label" hidden>参数 · JSON 数组<input id="agent-args" value="[]"></label><label id="sandbox-label" hidden>Codex Agent 文件权限<select id="agent-sandbox"><option value="read-only">只读工作区</option><option value="workspace-write">可编辑工作区（每次工作流先审批）</option></select></label>${agentModelFields()}<label>标识<input id="agent-id" required maxlength="80" pattern="[a-zA-Z0-9_][a-zA-Z0-9_.\\-]*" value="agent-${crypto.randomUUID().slice(0,8)}"></label><p id="probe" role="status"></p><p class="error"></p><div class="row"><button id="agent-test" type="button">测试地址</button><button class="primary" type="submit">连接</button></div></form>`);
 const kind=$('#agent-protocol'),endpoint=$('#agent-endpoint'),agentName=$('#agent-name');const picker=setupAgentModel(kind.value);kind.onchange=()=>{picker.changeProtocol(kind.value);const proc=kind.value==='process',inbox=kind.value==='local',codex=kind.value==='codex';$('#endpoint-label').hidden=inbox||codex;endpoint.required=!inbox&&!codex;$('#args-label').hidden=!proc;$('#sandbox-label').hidden=!codex;$('#agent-test').hidden=kind.value!=='http';$('#endpoint-label span').textContent=proc?'可执行程序':'调用地址';endpoint.placeholder=proc?'node':'http://127.0.0.1:8000/invoke';endpoint.value='';$('#probe').textContent=proc?'仅在工作流批准后启动。':inbox?'由本地 Agent 轮询收件箱并提交结果。':codex?'执行前需审批工作流，审核阶段始终只读。':'';if(codex&&!agentName.value)agentName.value='Codex++'};
 bind($('#agent-test'),async()=>{const resp=await api(people+'/test',{endpoint:endpoint.value.trim()});$('#probe').textContent=resp.status?`GET ${resp.status} · 尚未验证调用协议`:'地址不可达'});
 bind($('#agent-form'),async()=>{const body={name:$('#agent-name').value.trim(),id:$('#agent-id').value.trim(),protocol:kind.value,model:picker.value()};if(kind.value!=='local'&&kind.value!=='codex')body.endpoint=endpoint.value.trim();if(kind.value==='process')body.metadata={args:JSON.parse($('#agent-args').value)};if(kind.value==='codex')body.metadata={sandbox:$('#agent-sandbox').value};await api(people+'/register',body);modal.close();await render()},'submit')}
const option=(a,v)=>`<option value="${esc(a.id)}" ${a.id===v?'selected':''}>${esc(a.name)}${a.model!=null?' · '+esc(agentModelName(a)):''}</option>`;
function stages(){const el=$('#stages');if(!el)return;
 selected=selected.map((id,i)=>agents.some(a=>a.id===id)?id:(agents[i%2]?.id||''));
 el.innerHTML=selected.map((id,i)=>`<label class="step"><span>${i%2?'审核':i?'接力':'执行'}</span><select aria-label="${i<2?i?'审核 Agent':'执行 Agent':'后续 Agent '+(i+1)}">${agents.map(a=>option(a,id)).join('')}</select>${i>1?ib('close','移除阶段'):''}</label>`).join('');
 $$('.step',el).forEach((row,i)=>{$('select',row).onchange=e=>{selected[i]=e.target.value};bind($('button',row),()=>{selected.splice(i,1);stages()})});
}
const waitReason={verification:'等待核对上一次写入',global:'已达全局并发上限',workspace:'工作区名额已满',exclusive:'等待工作区独占执行结束',agent:'等待此 Agent 空闲',queued:'等待调度'};
function queuePanel(s){
 const row=(job,info)=>`<button class="queue-item" type="button" data-row="flow" data-id="${esc(job.workflowId)}"><span>${esc(agentName(job.agentId)||'查看任务')}</span><small>${esc(info)}</small>${icon('next')}</button>`;
 return `<section class="schedule" aria-label="任务调度"><div class="row"><h3>任务调度</h3><button type="button" class="quiet" id="limits">并发设置 ${icon('next')}</button></div>
 <div class="queue-totals"><span>运行中 <b>${s.running.length} / ${s.limits.global}</b></span><span>排队 <b>${s.queued.length}</b></span><span>待核对 <b>${s.verification.length}</b></span></div>
 ${s.verification.map(j=>row(j,'确认原执行者已停止')).join('')}
 ${s.running.map(j=>row(j,`${j.lease?.access==='read'?'只读':'独占'} · 最近续期 ${j.lease?time(j.lease.heartbeatAt):'未知'}`)).join('')}
 ${s.queued.map(j=>row(j,`第 ${j.position} 位 · ${waitReason[j.reason]}`)).join('')}</section>`;
}
function editSchedule(limits){
 const fields=[['global','全局并发'],['workspace','工作区并发'],['perAgent','单个 Agent 并发'],['leaseSeconds','租约时长（秒）']];
 dialog('并发设置',`<form id="limits-form"><p class="dim">只读 Codex 任务可以并行。写入、子进程和 HTTP 任务独占工作区。修改仅影响后续领取。</p>
 ${fields.map(([key,label])=>`<label>${label}<input type="number" required name="${key}" min="${key==='leaseSeconds'?10:1}" max="${key==='leaseSeconds'?3600:32}" value="${limits[key]}"></label>`).join('')}
 <p class="error"></p><div class="right"><button class="primary">保存设置</button></div></form>`);
 bind($('#limits-form'),async ev=>{
  const updates=Object.fromEntries([...new FormData(ev.target)].map(([k,v])=>[k,Number(v)]));
  await api(collab+'/scheduler',updates);modal.close();notify('已更新并发设置');await render();
 },'submit');
}
async function team(e){const [list,jobs,schedule]=await Promise.all([api(people),api(flows),api(collab+'/scheduler')]);if(epoch!==e)return;agents=list;
 const tools=`<button id="examples" class="quiet">本地示例</button><button class="primary" id="connect-agent">${icon('plus')}连接</button>`;
 page('Agents',tools,`<div class="roster">${list.length?list.map(a=>`<div class="device"><div class="badge">${icon(({process:'terminal',codex:'terminal',local:'mail',http:'globe'})[a.protocol]||'mail')}</div><button class="agent-info" data-agent="${esc(a.id)}"><b>${esc(a.name)}</b><small>${esc(protocol[a.protocol])} · ${esc(status[a.status])}</small></button><button type="button" class="model-link" data-model-for="${esc(a.id)}" aria-label="选择 ${esc(a.name)} 的模型" title="${esc(agentModelName(a))}">模型 · ${esc(agentModelName(a))} ${icon('down')}</button>${ib('close','移除 '+a.name,`data-del="${esc(a.id)}"`)}</div>`).join(''):'<button id="empty" class="empty">'+icon('plus')+'连接第一位 Agent</button>'}</div>
 ${list.length>=2?`<form id="workflow-form" class="composer"><textarea rows="2" id="workflow-instruction" aria-label="协作任务" required placeholder="交给团队的任务…">${esc(initialText)}</textarea><div class="stages" id="stages"></div><p class="error"></p><div class="row"><button id="add-workflow-stage" class="quiet" type="button">${icon('plus')}阶段</button><button class="primary">开始协作 ${icon('up')}</button></div></form>`:list.length?'<p>再连接一位 Agent，独立审核。</p>':''}
 <div id="queue-panel">${queuePanel(schedule)}</div><div class="row section"><h3>协作记录</h3>${ib('refresh','刷新','id="reload"')}</div><div id="flow-records">${rows(jobs.map(w=>({...w,kind:'flow'})))}</div>`);
 bind($('#limits'),()=>editSchedule(schedule.limits));
 const refreshQueue=async()=>{
  if(e!==epoch)return;
  try{
   const [next,entries]=await Promise.all([api(collab+'/scheduler'),api(flows)]);
   if(e!==epoch)return;
   const panel=$('#queue-panel'),history=$('#flow-records');
   if(!modal.open&&!panel.contains(document.activeElement)&&!history.contains(document.activeElement)){
    panel.innerHTML=queuePanel(next);history.innerHTML=rows(entries.map(w=>({...w,kind:'flow'})));
    bind($('#limits'),()=>editSchedule(next.limits));bindRows(panel);bindRows(history);
   }
  }catch(err){if(e===epoch)notify(reason(err))}
  if(e===epoch)timer=setTimeout(refreshQueue,3500);
 };
 timer=setTimeout(refreshQueue,3500);
 bind($('#connect-agent'),connect);bind($('#empty'),connect);bind($('#reload'),render);bind($('#examples'),async()=>{const [worker,reviewer,editor]=await api(collab+'/examples',{});selected=[worker.id,reviewer.id,editor.id,reviewer.id];if(!initialText)initialText='整理会议纪要；确认交付日期；整理会议纪要；发送验收清单';await render();notify('已加入本地文本示例，点击开始协作后可查看执行计划。')});
 $$('[data-model-for]').forEach(b=>bind(b,()=>editAgentModel(agents.find(a=>a.id===b.dataset.modelFor))));
 $$('[data-agent]').forEach(b=>bind(b,async()=>{const a=agents.find(x=>x.id===b.dataset.agent);const inbox=await api(`${people}/${a.id}/inbox`);dialog(a.name,`<p>${esc(a.id)} · ${esc(protocol[a.protocol])}</p>${show(a.endpoint?[a.endpoint,...(a.metadata?.args||[])].join('\n'):a.protocol==='codex'?'本机 Codex++ CLI':'本地收件箱')}<button type="button" id="change-agent-model">模型 · ${esc(agentModelName(a))} ${icon('down')}</button><h3>待处理</h3>${rows(inbox.map(({workflow:w})=>({...w,kind:'flow'})))}`,'[data-close]');bind($('#change-agent-model'),()=>editAgentModel(a));bindRows(modal)}));
 $$('[data-del]').forEach(b=>bind(b,()=>{const a=agents.find(x=>x.id===b.dataset.del);dialog('移除连接',`<p>${esc(a.name)}</p><button class="primary" id="confirm">确认移除</button>`,'#confirm');bind($('#confirm'),async()=>{await api(`${people}/${a.id}`,undefined,'DELETE');modal.close();render()})}));
 if(list.length>=2){if(selected.length<2)selected=[list[0].id,list[1].id];stages();$('#workflow-instruction').oninput=e=>initialText=e.target.value;
 bind($('#add-workflow-stage'),()=>{if(selected.length<64){selected.push(list.find(a=>a.id!==selected.at(-1)).id);stages()}});
 bind($('#workflow-form'),async()=>{if(!initialText.trim())throw new Error('请填写任务');if(selected.some((id,i)=>i%2&&id===selected[i-1]))throw new Error('执行与审核请选择不同的 Agent');const w=await api(flows,{instruction:initialText.trim(),stages:selected.map((agentId,i)=>({agentId,role:i%2?'reviewer':'worker'}))});initialText='';try{await api(`${flows}/${w.id}/start`,{})}finally{go('flow',w.id)}},'submit')}
 bindRows();}
function rows(items){return `<div class="records">${items.length?[...items].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).map(w=>`<button class="record" data-row="${esc(w.kind)}" data-id="${esc(w.id)}">${icon(w.kind==='flow'?'agents':'history')}<span>${esc(w.instruction)}</span><small>${esc(label(w))}</small><time>${esc(time(w.updatedAt))}</time>${icon('next')}</button>`).join(''):'<p class="dim">暂无记录</p>'}</div>`}
function bindRows(parent=root){$$('[data-row]',parent).forEach(b=>bind(b,()=>{modal.close();go(b.dataset.row,b.dataset.id)}))}
async function historyView(e){const [tasks,work]=await Promise.all([api('/tasks'),api(flows)]);if(epoch!==e)return;page('记录',ib('refresh','刷新','id="reload"'),rows([...tasks.map(t=>({...t,kind:'task'})),...work.map(t=>({...t,kind:'flow'}))]));bindRows();bind($('#reload'),render)}
const eventNames={'workflow.created':'已创建','stage.activated':'接单','stage.submitted':'已提交','stage.approved':'审核通过','stage.rejected':'已退回','stage.failed':'执行失败','stage.retried':'重试','handoff.created':'交接','agent.invoking':'正在调用','agent.completed':'执行结束','agent.event':'进度','message.sent':'消息','workflow.completed':'已完成','workflow.cancelled':'已取消','approval.required':'等待审批','approval.approved':'已批准','task.created':'已创建','task.status':'状态'};
Object.assign(eventNames,{'workflow.queued':'进入队列','approval.expired':'审批失效','stage.checkpoint':'保存检查点','workflow.forked':'从检查点分支','workspace.verification_required':'等待核对','workspace.verified':'已核对'});
function trace(items){return `<details id="trace"><summary>执行轨迹 · ${items.length}</summary>${items.map(v=>`<details class="line"><summary>${v.seq?'#'+v.seq+' ':''}${esc(eventNames[v.type]||v.type)} · ${esc(time(v.createdAt))}</summary>${show(v.data)}</details>`).join('')}</details>`}
function approval(a,workflow){if(!a)return '';const plan=a.preview,expired=Date.parse(a.expiresAt)<=Date.now();return `<article class="permission"><h3>${expired?'审批过期':'批准执行计划'}</h3>${workflow?`<p>工作目录：${esc(plan.cwd)} · 每棒最多 ${esc(plan.maxAttempts)} 次</p>${plan.stages.map(t=>`<div class="command"><b>${esc(t.name)}</b>${show([t.endpoint,...(t.args||[])].filter(Boolean).join('\n')||'收件箱')}${t.model!=null?`<small>${t.protocol==='codex'?'执行模型':'请求模型'}：${esc(agentModelName(t))}</small>`:''}${t.sandbox?`<small>工作区权限：${esc(t.sandbox)}</small>`:''}${t.instruction!==plan.instruction?show(t.instruction):''}${t.input!==undefined?show(t.input):''}</div>`).join('')}<p>后续 Agent 将收到交接结果与发给它的消息。</p>`:show(plan)}<div class="row"><button data-op="${workflow?'cancel':'reject'}">拒绝</button>${expired?workflow?'<button class="primary" data-op="start">重新预览</button>':'':'<button class="primary" data-op="approve">批准执行</button>'}</div></article>`}
async function detail(e,isFlow){const url=(isFlow?flows:'/tasks')+'/'+encodeURIComponent(docId);
 page(ib('back','返回','id="back"'),'<span id="state"></span>','<div id="detail"></div><div id="live"></div><div id="log"></div>');bind($('#back'),()=>go(isFlow?'agents':'history'));
 let stamp='',logStamp='';if(isFlow)agents=await api(people);
 async function refresh(force=false){if(e!==epoch)return;clearTimeout(timer);
 const [w,events,msg]=await Promise.all([api(url),api(url+'/events'),isFlow?api(url+'/messages'):[]]);if(e!==epoch)return;
 const active=['active','running','waiting_approval','pending'].includes(w.status);const key=JSON.stringify([w.status,w.revision,w.updatedAt,w.dispatch,w.approvalId,(w.dispatch==='waiting_approval'||w.status==='waiting_approval')?Math.floor(Date.now()/30000):null]);
 if(force||key!==stamp){const a=w.approvalId&&(w.status==='waiting_approval'||w.dispatch==='waiting_approval')?await api('/approvals/'+w.approvalId):null;if(e!==epoch)return;stamp=key;
 $('#state').textContent=label(w);let html=`<div class="question">${esc(w.instruction)}</div>`;
 if(isFlow){const t=w.stages.find(x=>x.id===w.currentStageId);html+=`<div class="track">${w.stages.map(x=>`<div class="${x===t?'current':''}"><b>${esc(agentName(x.agentId))}</b><small>${x.role==='worker'?'执行':'审核'} · ${esc(status[x.status])}</small>${x.model!=null?`<small>模型 · ${esc(x.model||'CLI 默认')}</small>`:''}</div>`).join('')}</div>`;
 html+=w.stages.map(x=>x.result!==undefined||x.review!==undefined||x.error?`<article class="outcome"><h3>${esc(agentName(x.agentId))}${x.attempt>1?' · 第 '+x.attempt+' 次':''}</h3>${x.result!==undefined?show(x.result.text??x.result):''}${x.review!==undefined?show(x.review):''}${x.error?`<p class="error">${esc(x.error)}</p>`:''}</article>`:'').join('');
 if(t&&w.status==='active'&&w.dispatch==='waiting_agent'){const review=t.role==='reviewer';html+=`<p class="dim">此 Agent 使用本地收件箱协议；它需要轮询收件箱并提交结果，当前不是 Codex++ 自动执行。</p><form class="manual"><label>${esc(agentName(t.agentId))} · 收件箱<textarea required rows="2" placeholder="${review?'审核意见…':'提交结果…'}"></textarea></label><div class="right">${review?'<button value="reject">退回</button>':''}<button class="primary" value="${review?'approve':'submit'}">${review?'审核通过':'提交结果'}</button></div><p class="error"></p></form>`}
 if(!a&&w.status==='active'&&(!w.dispatch||w.dispatch==='paused'))html+='<button class="primary" data-op="start">继续</button>';
 if(w.parent)html+=`<button class="quiet" data-flow-link="${esc(w.parent.workflowId)}">查看原任务</button>`;
 if(w.checkpoints?.length)html+=`<details class="checkpoints"><summary>检查点与产物 · ${w.checkpoints.length}</summary>${w.checkpoints.map(p=>{
  const stage=w.stages.find(x=>x.id===p.stageId);
  return `<div class="checkpoint"><span>${esc(agentName(stage?.agentId))} · ${{submit:'提交',approve:'通过',reject:'退回'}[p.action]} v${p.version}<br><small>${esc(time(p.at))}</small></span><button type="button" data-artifact="${esc(p.artifactId)}">查看产物</button>${p.nextStageId?`<button type="button" data-fork="${esc(p.id)}">从此处分支</button>`:''}</div>`
 }).join('')}</details>`;
 if(w.verification)html+=`<article class="permission"><h3>待核对工作区</h3><p>${esc(w.verification.reason)}</p><p>${esc(w.verification.workspace)}</p><button type="button" id="verify-stop">已确认停止并检查产物，解除占用</button></article>`;
 else if(w.status==='failed')html+='<button class="primary" data-op="retry">重试当前阶段</button>';
 }else {if(w.error)html+=`<p class="error">${esc(reason(new Error(w.error)))}</p>`;if(w.result!==undefined)html+=show(w.result?.text??w.result);if(Array.isArray(w.result?.workflowIds)&&w.result.workflowIds.length)html+=`<div class="workflow-links">${w.result.workflowIds.map(id=>`<button type="button" class="quiet" data-flow-link="${esc(id)}">${icon('agents')}打开协作任务</button>`).join('')}</div>`}
 html+=approval(a,isFlow);if(!a&&(active||isFlow&&w.status==='failed'))html+='<button class="quiet cancel" data-op="cancel">取消任务</button>';
 $('#detail').innerHTML=html;
 bind($('#verify-stop'),async()=>{await api(url+'/verify',{dispatchId:w.verification.dispatchId,stopped:true});await refresh(true)});
 $$('[data-artifact]').forEach(b=>bind(b,async()=>dialog('历史产物',show(await api(url+'/artifacts/'+encodeURIComponent(b.dataset.artifact))),'[data-close]')));
 $$('[data-fork]').forEach(b=>bind(b,async()=>{
  const fork=await api(url+'/fork',{checkpointId:b.dataset.fork});go('flow',fork.id);
  notify('已创建暂停的分支，点击继续后将从下一阶段开始。');
 }));
 $$('[data-op]').forEach(b=>bind(b,async()=>{if(busy)return;busy=true;try{await api(url+'/'+b.dataset.op,a?{approvalId:a.id}:{});await refresh(true)}finally{busy=false}}));
 $$('[data-flow-link]').forEach(b=>bind(b,()=>go('flow',b.dataset.flowLink)));
 const manual=$('.manual');bind(manual,async ev=>{const action=ev.submitter.value,stage=w.stages.find(x=>x.id===w.currentStageId);await api(`${url}/stages/${stage.id}/${action}`,{agentId:stage.agentId,revision:w.revision,artifactId:stage.handoff?.artifact?.id,requestId:crypto.randomUUID(),[action==='submit'?'result':'review']:$('textarea',manual).value.trim()});await refresh(true)},'submit');
 if(isFlow&&active&&!$('#message')){$('#live').innerHTML=`<form id="message"><select aria-label="收件人"><option value="">全组</option>${[...new Set(w.stages.map(x=>x.agentId))].map(id=>`<option value="${esc(id)}">${esc(agentName(id))}</option>`).join('')}</select><input required aria-label="消息" placeholder="留言…"><button>发送</button></form>`;bind($('#message'),async()=>{const f=$('#message input');await api(url+'/messages',{fromAgentId:'@user',toAgentId:$('#message select').value||undefined,data:f.value.trim()});f.value='';await refresh()},'submit')}if(!active)$('#live').innerHTML='';}
 const nextLog=[events.length,msg.length].join('/');if(logStamp!==nextLog){const open=$('#trace')?.open;logStamp=nextLog;$('#log').innerHTML=msg.map(m=>`<div class="message"><small>${esc(agentName(m.fromAgentId))} → ${esc(m.toAgentId?agentName(m.toAgentId):'全组')}</small>${m.type==='message'?show(m.data):m.type==='review'?show(m.data.review):'<span>已交接</span>'}</div>`).join('')+trace(events);if(open)$('#trace').open=true}
 if(e===epoch&&active){clearTimeout(timer);timer=setTimeout(()=>refresh().catch(err=>{if(e===epoch){notify(reason(err));$('#state').innerHTML='<button id="reconnect">重新连接</button>';bind($('#reconnect'),render)}}),w.dispatch==='running'||w.status==='running'?700:2600)}
 }await refresh()}
// Localized titles explain the everyday action. IDs are kept in the detail sheet.
const catalog={
 'builtin.files':['工作区文件','查找、阅读和整理项目文件。','files'],
 'builtin.shell':['终端命令','在工作目录运行命令和脚本。','terminal'],
 'builtin.http':['网络请求','读取网页数据，调用外部 API。','globe'],
 'builtin.git':['版本管理','查看变更、提交记录和分支。','branch'],
 'builtin.browser':['浏览器','读取页面或交给浏览器执行操作。','window'],
 'builtin.speech':['语音处理','连接音频转写与朗读服务。','sound'],
 'builtin.media':['图像与媒体','把生成、编辑任务交给媒体工具。','image'],
 'builtin.http-agent':['远程 Agent','用 HTTP 将任务发给其他服务。','network'],
 'builtin.process-agent':['本机 Agent','启动本地程序并接收执行结果。','terminal'],
 'builtin.collaboration':['协作接力','传递产物，安排复核和退回修改。','agents'],
 'playwright':['网页自动化','按步骤打开页面、填写表单、检查结果。','window'],
 'transcribe':['音频转写','把录音整理成带时间点的文字。','sound'],
 'speech':['文字朗读','准备朗读文本并选择声音和语速。','sound'],
 'imagegen':['图像创作','根据描述生成图片，或编辑已有图片。','image'],
 'verification-first-delivery':['交付前验证','交付前先运行检查，列出证据和未验证项。','verified'],
 'skill-workflow-orchestrator':['技能编排','根据任务选择技能，安排执行顺序。','route'],
 'dsh-autodl-draw-codex':['远程绘图','通过 AutoDL 工作流安排绘图任务。','image']
};
Object.assign(paths,{branch:'M6 3v12M6 15a3 3 0 1 0 .01 0M18 3a3 3 0 1 0 .01 0M18 9c0 6-9 2-9 9',window:'M3 4h18v16H3zM3 9h18M6 6.5h.2m3 0h.2',sound:'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',image:'M3 4h18v16H3zM3 17l5-5 4 4 4-5 5 6M10 9a1.6 1.6 0 1 1-3.2 0A1.6 1.6 0 1 1 10 9',network:'M4 16v-4h16v4M12 8v8M9 3h6v5H9zM2 16h4v5H2zm8 0h4v5h-4zm8 0h4v5h-4z',verified:'m12 3 8 3v6q0 5-8 9-8-4-8-9V6ZM8 12l3 3 5-6',route:'M8 5h8a3.5 3.5 0 1 1 0 7H8a3.5 3.5 0 1 0 0 7h8M4 3a2 2 0 1 0 .01 0M19 17a2 2 0 1 0 .01 0',copy:'M8 8h12v13H8zM4 16H3V3h12v1',folder:'M2 6a2 2 0 0 1 2-2h6l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 10h20'});
function copyFor(x){const id=x.id.replace(/^skill\./,'');return catalog[id]||catalog[x.displayName]||[x.displayName||id,x.description||'查看能力和使用方式',x.kind==='skill'?'skills':'plus']}
function libraryCards(items){return items.length?`<div class="library-grid">${items.map((x,i)=>{const [title,desc,k]=copyFor(x);return `<button class="cap-card" data-cap="${i}" ${x.enabled===false?'data-off="true"':''}><span class="cap-icon">${icon(k)}</span><span class="cap-body"><strong>${esc(title)}</strong><span>${esc(desc)}</span></span>${x.enabled===false?'<small>停用</small>':icon('next')}</button>`}).join('')}</div>`:'<p class="dim">当前没有可用项目</p>'}
function bindLibrary(items){$$('[data-cap]').forEach(b=>bind(b,()=>{const x=items[Number(b.dataset.cap)],isSkill=x.kind==='skill'||x.id.startsWith('skill.');const [title,desc]=copyFor(x);const active=x.enabled!==false;const actions=x.capabilities||[];const writing=actions.some(c=>x.approval?.[c]==='required');const jump={'builtin.files':['files','浏览文件'],'builtin.http-agent':['agents','管理连接'],'builtin.process-agent':['agents','管理连接'],'builtin.collaboration':['agents','发起协作']}[x.id];
 dialog(title,`<div class="cap-detail"><p>${esc(desc)}</p><dl><dt>状态</dt><dd>${active?isSkill?'已加载':'已启用':'已停用'}</dd><dt>类型</dt><dd>${({agent:'Agent 适配器',connector:'连接器',tool:'工具',skill:'技能'})[x.kind]||'扩展'}</dd><dt>标识</dt><dd>${esc(x.id)}</dd></dl><p>${isSkill?'将操作指引提供给模型，执行工具仍需按规则审批。':writing?'涉及受控操作时，执行前会显示审批预览。':'实际可用性取决于本机配置和所连接的服务。'}</p>${active&&(isSkill||jump)?`<button id="cap-use" class="primary">${isSkill?'用于对话':jump[1]} ${icon('next')}</button>`:''}</div>`,'[data-close]');
 bind($('#cap-use'),()=>{modal.close();if(isSkill){skill=x.id;mode='chat';go('home')}else{if(jump[0]==='files')filePath='.';go(jump[0])}})
 }))}
async function skills(e){const entries=await api('/skills');if(epoch!==e)return;page('技能',skill?'<button class="quiet" id="clear">清除选择</button>':'',libraryCards(entries));bindLibrary(entries);bind($('#clear'),()=>{skill='';render()})}
async function files(e){const job=await api('/tasks',{instruction:'工作区 · '+filePath,pluginId:'builtin.files',action:'file.list',input:{path:filePath}});if(e!==epoch)return;if(job.status!=='completed')throw new Error(job.error||'读取失败');const data=job.result;const list=Array.isArray(data)?data:data.entries??data.files??data.items??[];
 page('文件',filePath!=='.'?ib('back','上一级','id="parent"'):'',`<p class="dim">${esc(filePath)}</p><div class="records">${list.map((x,i)=>`<button class="record" data-file="${i}">${icon(x.isDirectory===true||['dir','directory','folder'].includes(x.kind||x.type)?'files':'skills')}<span>${esc(x.name||x)}</span>${icon('next')}</button>`).join('')||'<p>空目录</p>'}</div>`);bind($('#parent'),()=>{filePath=filePath.split('/').slice(0,-1).join('/')||'.';render()});$$('[data-file]').forEach(b=>bind(b,async()=>{const item=list[+b.dataset.file],p=filePath+'/'+(item.name||item);if(item.isDirectory===true||['dir','directory','folder'].includes(item.kind||item.type)){filePath=p;return render()}
 const r=await api('/tasks',{instruction:'预览 · '+p,pluginId:'builtin.files',action:'file.read',input:{path:p}});if(r.status!=='completed')throw new Error(r.error||'无法读取');const content=r.result?.content??r.result?.text??r.result;dialog(item.name||item,show(content)+'<button class="primary" id="use">添加到任务</button>','[data-close]');bind($('#use'),()=>{if(text(content).length>60000||attached.length>=4)throw new Error('文件过大或已满');attached.push({name:p,content:text(content)});modal.close();go('home')})}))}
async function settings(e){
 const [d,plugins,methods,wspace,modelOptions]=await Promise.all([api('/doctor'),api('/plugins'),api('/skills'),api('/workspace'),api('/conversation-model')]);if(e!==epoch)return;
 const modules=plugins.filter(x=>x.kind!=='skill'&&!x.id.startsWith('skill.'));
 const cwd=d.runtime.cwd, parts=cwd.split(/[\\/]/).filter(Boolean),folder=parts.pop()||cwd;
 const modelValue=(provider,model)=>`${provider}|${model||''}`;
 let selectedModel=modelValue(modelOptions.selected.provider,modelOptions.selected.model);
 page('设置',`<button class="identity" id="change" title="更换名字" aria-label="更换名字：${esc(name)}">${esc(name)} ${icon('edit')}</button>`,
 `<section class="workspace-info"><div class="directory">${icon('folder')}<div><span>当前工作目录</span><strong>${esc(folder)}</strong></div></div><div class="dir-actions">${ib('copy','复制路径','id="copy-workspace"')}<button class="primary" id="browse-workspace">浏览文件 ${icon('next')}</button></div><div class="fullpath">${esc(cwd)}</div>
 <div class="workspace-picker"><span>Gallon 工作区</span><b>${esc(wspace.selected)}</b>${wspace.restartRequired?'<small>已选择新目录，重启 Gallon 后生效</small>':'<small>任务、Agent 和文件操作都会在这里执行</small>'}<div class="row"><button id="choose-workspace" type="button">选择已有文件夹</button><button id="new-project" type="button" class="primary">在文件夹中新建项目</button></div></div></section>
 <section class="workspace-info model-info"><div class="directory">${icon('route')}<div><span>Gallon 对话模型</span><strong>负责理解任务、安排 Agent 和汇总结果</strong></div></div><label class="model-search">搜索供应商或模型<input id="conversation-model-search" type="search" placeholder="例如：Magpie、GPT、DeepSeek"></label><label class="model-picker">供应商与模型<select id="conversation-model" aria-label="选择 Gallon 对话模型"></select></label><div class="fullpath">Codex++ 走本机 Codex CLI；Magpie 走本机网关。Agent 执行仍遵守工作流审批。</div></section>
 <div class="config-meta"><span>${icon('globe')}当前对话模型 <b>${esc(d.model.configured?d.model.model:'未配置')}</b></span><span>${icon('terminal')}本地服务 <b>${esc(d.server.host)}:${esc(d.server.port)}</b></span></div>
 <div class="library-switch" role="group" aria-label="能力分类"><button id="ext-tab" aria-pressed="true">${icon('plus')}插件 <span>${modules.length}</span></button><button id="method-tab" aria-pressed="false">${icon('skills')}技能 <span>${methods.length}</span></button></div><div id="cards"></div>`);
 root.firstElementChild.classList.add('settings-view');
 function renderModelOptions(query=''){
  const needle=query.trim().toLocaleLowerCase(), groups=new Map();
  for(const option of modelOptions.options){
   const value=modelValue(option.provider,option.model), supplier=option.provider==='magpie'?`Magpie · ${option.supplier}`:option.supplier;
   if(needle&&!`${supplier} ${option.label} ${option.model}`.toLocaleLowerCase().includes(needle))continue;
   if(!groups.has(supplier))groups.set(supplier,[]);
   groups.get(supplier).push(`<option value="${esc(value)}" ${selectedModel===value?'selected':''} ${option.available?'':'disabled'}>${esc(option.label)}${option.available?'':' · 当前离线'}</option>`);
  }
  if(!groups.size)$('#conversation-model').innerHTML='<option disabled>没有匹配的模型</option>';
  else $('#conversation-model').innerHTML=[...groups].map(([supplier,options])=>`<optgroup label="${esc(supplier)}">${options.join('')}</optgroup>`).join('');
  const select=$('#conversation-model');
  if([...select.options].some(option=>option.value===selectedModel))select.value=selectedModel;
 }
 renderModelOptions();
 function tab(method){const entries=method?methods:modules;$('#ext-tab').setAttribute('aria-pressed',String(!method));$('#method-tab').setAttribute('aria-pressed',String(method));$('#cards').innerHTML=libraryCards(entries);bindLibrary(entries)}
 bind($('#ext-tab'),()=>tab(false));bind($('#method-tab'),()=>tab(true));tab(false);bind($('#change'),rename);
 bind($('#conversation-model'),async event=>{const [provider,model]=event.target.value.split('|');await api('/conversation-model',{provider,...(model?{model}:{})});selectedModel=modelValue(provider,model);notify('已保存 Gallon 对话模型')},'change');
 $('#conversation-model-search').oninput=event=>renderModelOptions(event.target.value);
 bind($('#copy-workspace'),async()=>{try{await navigator.clipboard.writeText(cwd);notify('路径已复制')}catch{dialog('复制路径',`<input readonly value="${esc(cwd)}" aria-label="工作目录">`);$('input',modal).select()}});
 bind($('#browse-workspace'),()=>{filePath='.';go('files')});
 bind($('#choose-workspace'),()=>{dialog('选择 Gallon 工作区',`<form id="workspace-form"><label>已有文件夹<input id="workspace-path" required value="${esc(wspace.selected)}" placeholder="C:\\Projects\\my-agent"></label><div class="row"><button type="button" id="pick-workspace">打开 Windows 文件夹选择器</button><button type="submit" class="primary">保存并应用</button></div><p>也可以直接填写完整路径。</p><p class="error"></p></form>`);bind($('#pick-workspace'),async()=>{const picked=await api('/workspace/pick',{initial:$('#workspace-path').value.trim()});if(!picked.cancelled)$('#workspace-path').value=picked.path});bind($('#workspace-form'),async()=>{const result=await api('/workspace/select',{path:$('#workspace-path').value.trim()});modal.close();notify(result.restartRequired?'已保存，重启 Gallon 后切换工作区':'工作区已更新');render()},'submit')});
 bind($('#new-project'),()=>{dialog('在指定文件夹中新建项目',`<form id="project-form"><label>父文件夹<input id="project-parent" required value="C:\\Gallon" placeholder="C:\\Projects"></label><div class="row"><button type="button" id="pick-parent">选择父文件夹</button></div><label>项目文件夹名<input id="project-name" required placeholder="例如：my-agent"></label><p>会创建“父文件夹\\项目文件夹名”，并将它设为 Gallon 工作区。</p><p class="error"></p><div class="row"><button type="submit" class="primary">创建并应用</button></div></form>`);bind($('#pick-parent'),async()=>{const picked=await api('/workspace/pick',{initial:$('#project-parent').value.trim()});if(!picked.cancelled)$('#project-parent').value=picked.path});bind($('#project-form'),async()=>{const result=await api('/workspace/projects',{parent:$('#project-parent').value.trim(),name:$('#project-name').value.trim()});modal.close();notify(result.restartRequired?'项目已创建，重启 Gallon 后切换工作区':'项目已创建并启用');render()},'submit')});
}
async function render(){clearTimeout(timer);const e=++epoch;const [v,k]=location.hash.slice(1).split('/');route=Object.hasOwn(views,v)||['flow','task'].includes(v)?v:'home';docId=k||'';const nav=route==='flow'?'agents':route==='task'?'history':route;
 $$('[data-nav]').forEach(b=>{b.classList.toggle('active',b.dataset.nav===nav);if(b.dataset.nav===nav)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current')});$('#location').textContent=route==='home'?'':name;root.innerHTML='';root.scrollTop=0;
 try{await ({home,agents:team,history:historyView,skills,files,settings,flow:e=>detail(e,true),task:e=>detail(e,false)})[route](e)}catch(err){if(e!==epoch)return;page(views[nav],'<button id="retry">重试</button>',`<p class="error">${esc(reason(err))}</p>`);bind($('#retry'),render)}}
window.addEventListener('hashchange',render);window.addEventListener('keydown',e=>{if(modal.open)return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='b'){e.preventDefault();$('#toggle').click()}});render();
