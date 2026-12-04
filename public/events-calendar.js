document.addEventListener('DOMContentLoaded', () => {
  const root=document.querySelector('[data-events-calendar]'); if(!root)return;
  let special=[]; try{special=JSON.parse(document.getElementById('events-calendar-data')?.textContent||'[]')}catch{}
  let meetingExceptions=[];
  fetch('/api/meeting-schedule',{cache:'no-store'}).then(r=>r.ok?r.json():{exceptions:[]}).then(data=>{meetingExceptions=Array.isArray(data.exceptions)?data.exceptions:[];render()}).catch(()=>{});
  const $=s=>root.querySelector(s), grid=$('[data-calendar-grid]'), weekGrid=$('[data-week-grid]'), agenda=$('[data-agenda]');
  const title=$('[data-calendar-title]'), heading=$('[data-selected-heading]'), detail=$('[data-selected-list]'), countLabel=$('[data-month-events]');
  const panel=$('[data-calendar-panel]'), list=$('[data-events-list]'), buttons=root.querySelectorAll('[data-calendar-view]');
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).map(p=>[p.type,p.value]));
  const today=parts.year+'-'+parts.month+'-'+parts.day;
  const date=k=>{const [y,m,d]=k.split('-').map(Number);return new Date(Date.UTC(y,m-1,d))};
  const key=d=>d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')+'-'+String(d.getUTCDate()).padStart(2,'0');
  const shift=(k,n)=>{const d=date(k);d.setUTCDate(d.getUTCDate()+n);return key(d)};
  const pretty=k=>new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long',year:'numeric'}).format(date(k));
  const short=k=>new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',weekday:'short',day:'numeric',month:'short'}).format(date(k));
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const renderDescription=value=>String(value||'').split(/\\n\\s*\\n/).map(block=>{const line=block.trim();const match=line.match(/^([^:]+):\\s*(https:\\/\\/[^\\s]+)$/);if(match){const label=esc(match[1]),url=esc(match[2]);return '<p><strong>'+label+':</strong> <a href="'+url+'" target="_blank" rel="noopener noreferrer">'+label+'</a></p>';}return '<p>'+esc(line).replace(/\\n/g,'<br>')+'</p>';}).join('');
  const category={'competition':'Speech competition','open-house':'Open house','workshop':'Workshop','social':'Club social','special':'Special event','other':'Club event'};
  const meetings=(y,m)=>{const a=[];for(let d=1;d<=new Date(Date.UTC(y,m+1,0)).getUTCDate();d++){const dt=new Date(Date.UTC(y,m,d));if(dt.getUTCDay()===2&&[1,2,4].includes(Math.floor((d-1)/7)+1))a.push(key(dt))}return a};
  const items=k=>{
    const out=[];const dt=date(k),occ=Math.floor((dt.getUTCDate()-1)/7)+1;
    const exception=meetingExceptions.find(item=>item.date===k);
    if(exception)out.push({kind:'closure',title:'No meeting tonight',description:exception.message,time:'',location:'',href:'/meetings',category:'Meeting schedule update'});
    else if(dt.getUTCDay()===2&&[1,2,4].includes(occ))out.push({kind:'meeting',title:'Avon Toastmasters meeting',description:'Come along, meet our members and see how Toastmasters works. Guests are always welcome and there is no obligation to speak. We meet on the 1st, 2nd and 4th Tuesday of each month.\n\nMeeting information: https://toastmasters.net.nz/meetings\n\nWebsite: https://toastmasters.net.nz',time:'7:00–8:30 pm',startTime:'19:00',endTime:'20:30',location:'St Albans Community Centre, 1049 Colombo Street, Christchurch',href:'/meetings',category:'Regular club meeting'});
    special.filter(e=>e.date===k).forEach(e=>{const slug=e.slug||String(e.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');out.push({...e,kind:'event',time:e.startTime?(e.startTime+(e.endTime?'–'+e.endTime:'')):'',href:'/events/'+encodeURIComponent(slug),ics:'/events/'+encodeURIComponent(slug)+'/calendar.ics',category:category[e.category]||'Club event'})});
    return out;
  };
  let cursor=date(today);cursor.setUTCDate(1);let selected=today,view='month';
  const eventCard=(it)=>'<article class="calendar-item calendar-item--'+it.kind+'"><span class="calendar-item__type">'+esc(it.category)+'</span><strong>'+esc(it.title)+'</strong>'+(it.time?'<span class="calendar-item__time">'+esc(it.time)+'</span>':'')+(it.location?'<span class="calendar-item__location">'+esc(it.location)+'</span>':'')+'<a href="'+esc(it.href)+'">'+(it.kind==='meeting'?'Meeting information':'Event details')+' <span aria-hidden="true">→</span></a></article>';
  const calendarUtcStamp=(date,time)=>{const [y,m,d]=date.split('-').map(Number),[hh,mm]=time.split(':').map(Number);const target=Date.UTC(y,m-1,d,hh,mm);let guess=target;for(let n=0;n<3;n++){const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(guess));const v=Object.fromEntries(parts.map(p=>[p.type,p.value]));const represented=Date.UTC(Number(v.year),Number(v.month)-1,Number(v.day),Number(v.hour),Number(v.minute));guess+=target-represented;}return new Date(guess).toISOString().replace(/[-:]/g,'').replace(/\\.\\d{3}Z$/,'Z')};
  const googleUrl=it=>{if(it.kind==='closure')return '#';const start=calendarUtcStamp(selected,it.startTime||'19:00'),end=calendarUtcStamp(selected,it.endTime||'20:30');const meetingDetails="You're invited to Avon Toastmasters!\n\nCome along to see how Toastmasters helps people build confidence in public speaking, communication and leadership in a friendly, supportive club. Guests are welcome, visits are free, and there is absolutely no obligation to speak.\n\nTIME: 7:00–8:30 pm (New Zealand local time). Please arrive 10–15 minutes early so we can welcome you.\n\nVENUE: St Albans Community Centre, 1049 Colombo Street, Christchurch, New Zealand.\n\nCAR PARKING: 126 Caledonian Road, Christchurch.\n\nFind out more: https://toastmasters.net.nz/\nQuestions? hello@toastmasters.net.nz | 027 608 4338";const details=it.kind==='meeting'?meetingDetails:(it.description||'')+'\\n\\nEvent information: https://toastmasters.net.nz'+it.href;const p=new URLSearchParams({action:'TEMPLATE',text:it.kind==='meeting'?'Avon Toastmasters — Club Meeting':it.title,dates:start+'/'+end,details,location:it.kind==='meeting'?'St Albans Community Centre, 1049 Colombo Street, Christchurch, New Zealand':(it.location||''),ctz:'Pacific/Auckland'});return 'https://calendar.google.com/calendar/u/0/r/eventedit?'+p.toString()};
  const previewCard=it=>'<article class="calendar-preview calendar-preview--'+it.kind+'">'+(it.imageUrl?'<img class="calendar-preview__image" src="'+esc(it.imageUrl)+'" alt="'+esc(it.title)+'">':'')+'<div class="calendar-preview__body"><span class="calendar-item__type">'+esc(it.category)+'</span><h4>'+esc(it.title)+'</h4><p class="calendar-preview__when">'+esc(pretty(selected))+(it.time?' · '+esc(it.time):'')+'</p>'+(it.location?'<p class="calendar-preview__where">'+esc(it.location)+'</p>':'')+(it.description?'<div class="calendar-preview__description">'+renderDescription(it.description)+'</div>':'')+'<div class="calendar-preview__actions">'+(it.kind==='closure'?'':'<a class="btn btn-blue" href="'+esc(it.href)+'">'+(it.kind==='meeting'?'Meeting information':'View event page')+' ↗</a><a class="calendar-preview__calendar" href="'+esc(googleUrl(it))+'" target="_blank" rel="noopener">Add to Google Calendar</a>'+(it.ics?'<a class="calendar-preview__download" href="'+esc(it.ics)+'">Download calendar file</a>':''))+'</div></div></article>';
  const selectedRender=()=>{heading.textContent=pretty(selected);const a=items(selected);detail.innerHTML=a.length?a.map(previewCard).join(''):'<div class="calendar-no-events"><span aria-hidden="true">✦</span><p>Nothing scheduled for this date.</p><small>Select another date to see upcoming club activities.</small></div>'};
  const monthRender=()=>{
    const y=cursor.getUTCFullYear(),m=cursor.getUTCMonth(),first=(new Date(Date.UTC(y,m,1)).getUTCDay()+6)%7,days=new Date(Date.UTC(y,m+1,0)).getUTCDate();
    title.textContent=new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',month:'long',year:'numeric'}).format(cursor);
    const all=[];for(let d=1;d<=days;d++)all.push(key(new Date(Date.UTC(y,m,d))));
    countLabel.textContent=all.reduce((n,k)=>n+items(k).length,0)+' scheduled items';
    let out=Array(first).fill('<div class="calendar-day calendar-day--blank" aria-hidden="true"></div>');
    all.forEach(k=>{const a=items(k),n=date(k).getUTCDate();out.push('<button type="button" class="calendar-day'+(k===today?' is-today':'')+(k===selected?' is-selected':'')+(a.length?' has-items':'')+'" data-calendar-date="'+k+'" aria-pressed="'+(k===selected)+'"><span class="calendar-day-number">'+n+'</span><span class="calendar-day-events">'+a.slice(0,2).map(x=>'<span class="calendar-chip calendar-chip--'+x.kind+'">'+esc(x.time?x.time+' · ':'')+esc(x.title)+'</span>').join('')+(a.length>2?'<span class="calendar-more">+'+(a.length-2)+' more</span>':'')+'</span></button>')});
    while(out.length%7)out.push('<div class="calendar-day calendar-day--blank" aria-hidden="true"></div>');
    grid.innerHTML=out.join('');
  };
  const weekRender=()=>{
    const start=shift(selected,-date(selected).getUTCDay()),days=Array.from({length:7},(_,i)=>shift(start,i));
    title.textContent='Week of '+new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',day:'numeric',month:'long',year:'numeric'}).format(date(start));
    countLabel.textContent=days.reduce((n,k)=>n+items(k).length,0)+' scheduled items';
    weekGrid.innerHTML=days.map(k=>'<section class="calendar-week-day'+(k===today?' is-today':'')+'"><button type="button" data-calendar-date="'+k+'" class="calendar-week-date">'+esc(short(k))+'</button><div class="calendar-week-items">'+(items(k).map(eventCard).join('')||'<p class="calendar-week-empty">No events</p>')+'</div></section>').join('');
  };
  const agendaRender=()=>{
    title.textContent='Upcoming meetings & events';const end=shift(today,90),dates=[];
    for(let k=today;k<=end;k=shift(k,1)){if(items(k).length)dates.push(k)}
    countLabel.textContent=dates.length+' dates over the next 90 days';
    agenda.innerHTML=dates.length?dates.map(k=>'<section class="calendar-agenda-day"><time datetime="'+k+'"><strong>'+esc(date(k).getUTCDate())+'</strong><span>'+esc(new Intl.DateTimeFormat('en-NZ',{timeZone:'UTC',month:'short',weekday:'short'}).format(date(k)))+'</span></time><div>'+items(k).map(eventCard).join('')+'</div></section>').join(''):'<p class="calendar-no-events">No upcoming events are currently scheduled.</p>';
  };
  const render=()=>{
    grid.hidden=false;
    monthRender();
    selectedRender();
  };
  const setView=()=>{view='month';panel.hidden=false;list.hidden=false;render()};
  root.addEventListener('click',e=>{const b=e.target.closest('[data-calendar-date]');if(b){selected=b.dataset.calendarDate;if(view==='week'||view==='agenda'){cursor=date(selected);cursor.setUTCDate(1)}render()}});
  $('[data-calendar-prev]').addEventListener('click',()=>{if(view==='week')selected=shift(selected,-7);else cursor=new Date(Date.UTC(cursor.getUTCFullYear(),cursor.getUTCMonth()-1,1));render()});
  $('[data-calendar-next]').addEventListener('click',()=>{if(view==='week')selected=shift(selected,7);else cursor=new Date(Date.UTC(cursor.getUTCFullYear(),cursor.getUTCMonth()+1,1));render()});
  $('[data-calendar-today]').addEventListener('click',()=>{selected=today;cursor=date(today);cursor.setUTCDate(1);render()});
  setView();
});