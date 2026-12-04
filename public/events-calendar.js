document.addEventListener('DOMContentLoaded', () => {
  const root = document.querySelector('[data-events-calendar]');
  if (!root) return;
  let specialEvents = [];
  try { specialEvents = JSON.parse(document.getElementById('events-calendar-data')?.textContent || '[]'); } catch {}
  const $ = selector => root.querySelector(selector);
  const grid = $('[data-calendar-grid]'), monthLabel = $('[data-calendar-title]');
  const selectedHeading = $('[data-selected-heading]'), selectedList = $('[data-selected-list]');
  const monthEventsLabel = $('[data-month-events]');
  const calendarPanel = $('[data-calendar-panel]'), listPanel = $('[data-events-list]');
  const viewButtons = root.querySelectorAll('[data-calendar-view]');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ',{timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
  const todayKey = parts.year+'-'+parts.month+'-'+parts.day;
  const parseKey = key => { const a=key.split('-').map(Number); return new Date(Date.UTC(a[0],a[1]-1,a[2])); };
  const keyOf = d => d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')+'-'+String(d.getUTCDate()).padStart(2,'0');
  const prettyDate = key => new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long',year:'numeric'}).format(parseKey(key));
  const escapeHtml = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const categories = {competition:'Speech competition','open-house':'Open house',workshop:'Workshop',social:'Club social',special:'Special event',other:'Club event'};
  const meetingDays = (year,month) => {
    const days=[], count=new Date(Date.UTC(year,month+1,0)).getUTCDate();
    for(let day=1;day<=count;day++){const d=new Date(Date.UTC(year,month,day));const occurrence=Math.floor((day-1)/7)+1;if(d.getUTCDay()===2&&[1,2,4].includes(occurrence))days.push(keyOf(d));}
    return days;
  };
  const getItems = key => {
    const meeting=meetingDays(...key.split('-').map(Number).map((v,i)=>i===1?v-1:v)).includes(key)
      ? [{kind:'meeting',title:'Regular Avon Toastmasters meeting',time:'7:00 pm',location:'St Albans Community Centre, 1049 Colombo Street, Christchurch',href:'/meetings'}] : [];
    const events=specialEvents.filter(e=>e.date===key).map(e=>({kind:'event',title:e.title,time:e.startTime?(e.startTime+(e.endTime?'–'+e.endTime:'')):'',location:e.location||'',href:'/events/'+encodeURIComponent(e.slug||String(e.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')),category:categories[e.category]||'Club event'}));
    return meeting.concat(events);
  };
  let month=parseKey(todayKey); month=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth(),1));
  let selectedDate=todayKey;
  const renderSelected=()=>{
    selectedHeading.textContent=prettyDate(selectedDate);
    const items=getItems(selectedDate);
    if(!items.length){selectedList.innerHTML='<div class="calendar-no-events"><span aria-hidden="true">✦</span><p>Nothing scheduled for this date.</p><small>Choose another date to explore the club calendar.</small></div>';return;}
    selectedList.innerHTML=items.map(item=>'<article class="calendar-selected-event calendar-selected-event--'+item.kind+'"><span class="calendar-event-type">'+escapeHtml(item.category||(item.kind==='meeting'?'Regular meeting':'Club event'))+'</span><h4>'+escapeHtml(item.title)+'</h4>'+(item.time?'<p class="calendar-event-time">'+escapeHtml(item.time)+'</p>':'')+(item.location?'<p class="calendar-event-location">'+escapeHtml(item.location)+'</p>':'')+'<a href="'+escapeHtml(item.href)+'">'+(item.kind==='meeting'?'Meeting information':'View event details')+' <span aria-hidden="true">→</span></a></article>').join('');
  };
  const render=()=>{
    const year=month.getUTCFullYear(), m=month.getUTCMonth(), first=new Date(Date.UTC(year,m,1)).getUTCDay(), count=new Date(Date.UTC(year,m+1,0)).getUTCDate();
    const start=keyOf(new Date(Date.UTC(year,m,1))), end=keyOf(new Date(Date.UTC(year,m,count)));
    const dates=new Set(meetingDays(year,m));
    specialEvents.forEach(e=>{if(e.date>=start&&e.date<=end)dates.add(e.date);});
    const total=[...dates].reduce((n,key)=>n+getItems(key).length,0);
    monthLabel.textContent=new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',month:'long',year:'numeric'}).format(month);
    monthEventsLabel.textContent=total+' '+(total===1?'meeting or event':'meetings and events')+' this month';
    const cells=[];
    for(let i=0;i<first;i++)cells.push('<div class="calendar-day calendar-day--blank" aria-hidden="true"></div>');
    for(let day=1;day<=count;day++){
      const key=keyOf(new Date(Date.UTC(year,m,day))), items=getItems(key), today=key===todayKey, chosen=key===selectedDate;
      const dots=items.slice(0,3).map(item=>'<span class="calendar-dot calendar-dot--'+item.kind+'" aria-hidden="true"></span>').join('');
      const label=prettyDate(key)+(items.length?', '+items.length+' '+(items.length===1?'item':'items'):'');
      cells.push('<button type="button" class="calendar-day'+(today?' is-today':'')+(chosen?' is-selected':'')+(items.length?' has-items':'')+'" data-calendar-date="'+key+'" aria-label="'+escapeHtml(label)+'" aria-pressed="'+chosen+'"><span class="calendar-day-number">'+day+'</span>'+(items.length?'<span class="calendar-day-dots">'+dots+'</span><span class="calendar-day-count">'+items.length+'</span>':'')+'</button>');
    }
    while(cells.length%7)cells.push('<div class="calendar-day calendar-day--blank" aria-hidden="true"></div>');
    grid.innerHTML=cells.join('');
    renderSelected();
  };
  const setView=view=>{calendarPanel.hidden=view!=='calendar';listPanel.hidden=view!=='list';viewButtons.forEach(b=>{const active=b.dataset.calendarView===view;b.classList.toggle('is-active',active);b.setAttribute('aria-pressed',String(active));});};
  grid.addEventListener('click',e=>{const button=e.target.closest('[data-calendar-date]');if(button){selectedDate=button.dataset.calendarDate;render();}});
  $('[data-calendar-prev]').addEventListener('click',()=>{month=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()-1,1));render();});
  $('[data-calendar-next]').addEventListener('click',()=>{month=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,1));render();});
  $('[data-calendar-today]').addEventListener('click',()=>{month=new Date(Date.UTC(parseKey(todayKey).getUTCFullYear(),parseKey(todayKey).getUTCMonth(),1));selectedDate=todayKey;render();});
  viewButtons.forEach(b=>b.addEventListener('click',()=>setView(b.dataset.calendarView)));
  setView('calendar');render();
});