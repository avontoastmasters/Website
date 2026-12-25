require('dotenv').config();

const express = require('express');
const sanitizeHtml = require('sanitize-html');
const helmet = require('helmet');
const compression = require('compression');
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');
const heicConvert = require('heic-convert');
const Admin2FA = require('./admin-2fa');

const app = express();
const PORT = process.env.PORT || 3002;

app.disable('x-powered-by');
// The app is behind the site's Nginx reverse proxy.
app.set('trust proxy', 1);

// Redirect the alternate www hostname to the canonical non-www domain.
app.use((req, res, next) => {
  if (req.hostname === 'www.toastmasters.net.nz') return res.redirect(301, 'https://toastmasters.net.nz' + req.originalUrl);
  next();
});

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

app.use(compression());
// Allow long-form blog articles to be saved while keeping a bounded request size.
app.use(express.json({ limit: '100kb', type: 'application/json' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Small in-memory limiter: maximum 5 contact attempts per IP per 15 minutes.
const contactAttempts = new Map();
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT = 5;

setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of contactAttempts) {
    if (now - record.startedAt >= RATE_WINDOW_MS) contactAttempts.delete(ip);
  }
}, RATE_WINDOW_MS).unref();

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1F\x7F]/g, ' ').trim().slice(0, maxLength);
}

function cleanMultilineText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '')
    .trim()
    .slice(0, maxLength);
}

async function verifyTurnstile(token, remoteIp, expectedAction = 'contact') {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret || !token) return false;

  const body = new URLSearchParams({
    secret,
    response: token
  });
  if (remoteIp) body.set('remoteip', remoteIp);

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;

    const result = await response.json();
    return result.success === true &&
      result.action === expectedAction &&
      ['toastmasters.net.nz', 'www.toastmasters.net.nz'].includes(result.hostname);
  } catch (error) {
    console.error('Turnstile verification failed:', error.message);
    return false;
  }
}


/* Simple Avon webmaster announcement administration. */
const announcementFile = path.join(__dirname, 'data', 'announcement.json');
const ADMIN_COOKIE = 'avon_admin_session';
const ADMIN_PENDING_COOKIE = 'avon_admin_pending';
const adminPendingNonces = new Map();
const ADMIN_SESSION_MS = 45 * 60 * 1000;
const ADMIN_TURNSTILE_SITE_KEY = '0x4AAAAAAGOdEcQMTT3VMD9-';
const adminAttempts = new Map();

const adminUsersFile=path.join(__dirname,'data','admin-users.json'),adminSettingsFile=path.join(__dirname,'data','admin-settings.json');
function readAdminUsers(){try{const v=JSON.parse(fs.readFileSync(adminUsersFile,'utf8'));return Array.isArray(v)?v:[]}catch{return[]}}
function writeAdminUsers(users){fs.mkdirSync(path.dirname(adminUsersFile),{recursive:true,mode:0o750});const t=adminUsersFile+'.tmp';fs.writeFileSync(t,JSON.stringify(users,null,2)+'\n',{mode:0o600});fs.renameSync(t,adminUsersFile)}
const CLUB_NOTIFICATION_EMAIL='hello@toastmasters.net.nz';
function normaliseEmailRecipients(value,fallback=[]){
  const source=Array.isArray(value)?value:(typeof value==='string'?value.split(/[\r\n,;]+/):fallback);
  return [...new Set(source.map(item=>cleanText(String(item||''),254).toLowerCase()).filter(item=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))].slice(0,10);
}
function readAdminSettings(){
  const defaults={sessionMinutes:45,meetingSchedule:{exceptions:[]},maintenance:{enabled:false,title:'We’ll be back shortly',message:'We’re carrying out scheduled maintenance to improve the Avon Toastmasters website. Please check back soon.',startAt:'',endAt:''},emailNotifications:{guestbookAdditionalRecipients:[],contactRecipients:normaliseEmailRecipients(process.env.CONTACT_TO||'',[]).filter(address=>address!==CLUB_NOTIFICATION_EMAIL)}};
  try{
    const v=JSON.parse(fs.readFileSync(adminSettingsFile,'utf8'));
    const m=v.maintenance&&typeof v.maintenance==='object'?v.maintenance:{};
    const e=v.emailNotifications&&typeof v.emailNotifications==='object'?v.emailNotifications:{};
    const rawMeetingSchedule=v.meetingSchedule&&typeof v.meetingSchedule==='object'?v.meetingSchedule:{};
    const meetingExceptions=Array.isArray(rawMeetingSchedule.exceptions)?rawMeetingSchedule.exceptions.map(item=>({date:typeof item.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(item.date)?item.date:'',message:cleanMultilineText(item.message,240)})).filter(item=>item.date&&item.message).slice(0,100):[];
    return{...defaults,...v,meetingSchedule:{exceptions:meetingExceptions},sessionMinutes:[30,45,60].includes(Number(v.sessionMinutes))?Number(v.sessionMinutes):45,maintenance:{...defaults.maintenance,...m,enabled:m.enabled===true,title:cleanText(m.title,100)||defaults.maintenance.title,message:cleanMultilineText(m.message,1000)||defaults.maintenance.message,startAt:typeof m.startAt==='string'?m.startAt:'',endAt:typeof m.endAt==='string'?m.endAt:''},emailNotifications:{guestbookAdditionalRecipients:normaliseEmailRecipients(e.guestbookAdditionalRecipients,[]).filter(address=>address!==CLUB_NOTIFICATION_EMAIL),contactRecipients:normaliseEmailRecipients(e.contactRecipients,defaults.emailNotifications.contactRecipients).filter(address=>address!==CLUB_NOTIFICATION_EMAIL)}};
  }catch{return defaults}
}
function maintenanceStatus(){const m=readAdminSettings().maintenance,now=Date.now();if(!m.enabled)return 'disabled';if(m.startAt&&Date.parse(m.startAt)>now)return 'scheduled';if(m.endAt&&Date.parse(m.endAt)<=now)return 'ended';return 'active'}
function isMaintenanceActive(){return maintenanceStatus()==='active'}
function formatNZDateTimeInput(value){if(!value)return '';const date=new Date(value);if(Number.isNaN(date.getTime()))return '';const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date);const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute}
function writeAdminSettings(v){fs.mkdirSync(path.dirname(adminSettingsFile),{recursive:true,mode:0o750});const t=adminSettingsFile+'.tmp';fs.writeFileSync(t,JSON.stringify(v,null,2)+'\n',{mode:0o600});fs.renameSync(t,adminSettingsFile)}
function hashAdminPassword(p){return new Promise((resolve,reject)=>{const salt=crypto.randomBytes(24);crypto.scrypt(p,salt,64,(e,d)=>e?reject(e):resolve('scrypt$'+salt.toString('hex')+'$'+d.toString('hex')))})}
function verifyPasswordHash(p,h){const a=String(h||'').split('$');if(a.length!==3||a[0]!=='scrypt'||!/^[a-f0-9]{32,}$/.test(a[1])||!/^[a-f0-9]{128}$/.test(a[2]))return Promise.resolve(false);return new Promise((resolve,reject)=>crypto.scrypt(p,Buffer.from(a[1],'hex'),64,(e,d)=>{if(e)return reject(e);const x=Buffer.from(a[2],'hex');resolve(d.length===x.length&&crypto.timingSafeEqual(d,x))}))}
function ensureInitialAdmin(){if(fs.existsSync(adminUsersFile))return;const username=cleanText(process.env.ADMIN_USERNAME||'webmaster',80),passwordHash=process.env.ADMIN_PASSWORD_HASH||'';if(username&&passwordHash)writeAdminUsers([{id:crypto.randomUUID(),username,passwordHash,role:'administrator',enabled:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),sessionVersion:1}])}
ensureInitialAdmin();

const announcementUploadDir = path.join(__dirname, 'public', 'uploads', 'announcements');
const announcementUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
function safeAnnouncementImage(value) {
  const image = cleanText(value, 240);
  return /^\/uploads\/(?:announcements|media)\/[a-f0-9-]{36}\.webp$/.test(image) ? image : '';
}

const eventFile = path.join(__dirname, 'data', 'events.json');

function readEvents() {
  try {
    const value = JSON.parse(fs.readFileSync(eventFile, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function writeEvents(items) {
  fs.mkdirSync(path.dirname(eventFile), { recursive: true, mode: 0o750 });
  const temporaryFile = eventFile + '.tmp';
  fs.writeFileSync(temporaryFile, JSON.stringify(items, null, 2) + '\n', { mode: 0o640 });
  fs.renameSync(temporaryFile, eventFile);
}
function eventDateTime(item) {
  return (item.date || '9999-12-31') + 'T' + (item.startTime || '00:00');
}
function slugifyEvent(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

function eventSlug(item) {
  return item.slug || slugifyEvent(item.title) || item.id;
}

function eventUrl(item) {
  return 'https://toastmasters.net.nz/events/' + encodeURIComponent(eventSlug(item));
}

function escapeXml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;'
  })[character]);
}

function eventEndDateTime(item) {
  return (item.date || '9999-12-31') + 'T' + (item.endTime || '23:59');
}

function eventHasFinished(item, now = nzDateTime()) {
  return eventEndDateTime(item) <= now;
}

function getPublicEvents() {
  const now = nzDateTime();
  return readEvents()
    .filter(item =>
      item.enabled === true &&
      item.title &&
      item.description &&
      item.date &&
      !eventHasFinished(item, now)
    )
    .sort((a, b) => eventDateTime(a).localeCompare(eventDateTime(b)));
}

function readAnnouncements() {
  try {
    const value = JSON.parse(fs.readFileSync(announcementFile, 'utf8'));
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && value.title) return [{ ...value, id: value.id || 'legacy-' + crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24) }];
  } catch {}
  return [];
}
function writeAnnouncements(items) {
  fs.mkdirSync(path.dirname(announcementFile), { recursive: true, mode: 0o750 });
  const temporaryFile = announcementFile + '.tmp';
  fs.writeFileSync(temporaryFile, JSON.stringify(items, null, 2) + '\n', { mode: 0o640 });
  fs.renameSync(temporaryFile, announcementFile);
}
function nzDateTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return value.year + '-' + value.month + '-' + value.day + 'T' + value.hour + ':' + value.minute;
}
function announcementStart(item) {
  if (item.startDate) return item.startDate + 'T' + (item.startTime || '00:00');
  return '0000-01-01T00:00';
}
function announcementEnd(item) {
  if (!item.endDate) return null;
  return item.endDate + 'T' + (item.endTime || '23:59');
}
function announcementsOverlap(first, second) {
  const firstStart = announcementStart(first);
  const secondStart = announcementStart(second);
  const firstEnd = announcementEnd(first) || '9999-12-31T23:59';
  const secondEnd = announcementEnd(second) || '9999-12-31T23:59';
  return firstStart < secondEnd && secondStart < firstEnd;
}
function findAnnouncementConflict(items, candidate) {
  return items.find(item => item.enabled && item.id !== candidate.id && announcementsOverlap(item, candidate));
}
function expireAnnouncements(items, now = nzDateTime()) {
  let changed = false;
  for (const item of items) {
    const end = announcementEnd(item);
    if (item.enabled === true && end && now >= end) {
      item.enabled = false;
      item.expiredAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) writeAnnouncements(items);
  return items;
}
function getPublicAnnouncement() {
  const now = nzDateTime();
  return readAnnouncements().find(item => item.enabled === true && item.title && item.message &&
    announcementStart(item) <= now && (!announcementEnd(item) || now < announcementEnd(item))) || null;
}
function getCookie(req, name) {
  for (const cookie of (req.headers.cookie || '').split(';')) {
    const separator = cookie.indexOf('=');
    if (separator >= 0 && cookie.slice(0, separator).trim() === name) return cookie.slice(separator + 1).trim();
  }
  return '';
}
function createAdminToken(p){const body=Buffer.from(JSON.stringify(p)).toString('base64url');const sig=crypto.createHmac('sha256',process.env.ADMIN_SESSION_SECRET).update(body).digest('base64url');return body+'.'+sig}
function getAdminSession(req){const t=getCookie(req,ADMIN_COOKIE),i=t.lastIndexOf('.');if(i<1||!process.env.ADMIN_SESSION_SECRET)return null;const b=t.slice(0,i),s=Buffer.from(t.slice(i+1)),e=Buffer.from(crypto.createHmac('sha256',process.env.ADMIN_SESSION_SECRET).update(b).digest('base64url'));if(s.length!==e.length||!crypto.timingSafeEqual(s,e))return null;try{const p=JSON.parse(Buffer.from(b,'base64url').toString('utf8'));if(!p||p.expiresAt<=Date.now()||!p.userId||!p.csrf)return null;const u=readAdminUsers().find(x=>x.id===p.userId&&x.enabled&&Number(x.sessionVersion||1)===Number(p.sessionVersion));return u?{...p,username:u.username,role:u.role}:null}catch{return null}}
function setAdminCookie(res,p){
  const value = ADMIN_COOKIE+'='+createAdminToken(p)+
    '; HttpOnly; Secure; SameSite=Strict; Max-Age='+
    (readAdminSettings().sessionMinutes*60);

  res.setHeader('Set-Cookie',[
    value+'; Path=/',
    ADMIN_COOKIE+'=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0'
  ]);
}

function clearAdminCookie(res){
  res.setHeader('Set-Cookie',[
    ADMIN_COOKIE+'=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
    ADMIN_COOKIE+'=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0'
  ]);
}

function createPendingToken(p){
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  const signature = crypto.createHmac('sha256', process.env.ADMIN_SESSION_SECRET)
    .update('pending:'+body).digest('base64url');
  return body+'.'+signature;
}

function setPendingCookie(res,p){
  const now = Date.now();

  for (const [key, expiry] of adminPendingNonces) {
    if (expiry <= now) adminPendingNonces.delete(key);
  }

  const nonce = crypto.randomBytes(24).toString('hex');
  const pendingLifetimeMs = 10 * 60 * 1000;
  const payload = {...p, nonce, expiresAt:now+pendingLifetimeMs};

  adminPendingNonces.set(nonce,payload.expiresAt);

  res.append(
    'Set-Cookie',
    ADMIN_PENDING_COOKIE+'='+createPendingToken(payload)+
    '; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=600'
  );

  return payload;
}

function clearPendingCookie(res,p){
  if(p&&p.nonce) adminPendingNonces.delete(p.nonce);

  res.append(
    'Set-Cookie',
    ADMIN_PENDING_COOKIE+'=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0'
  );
}

function getPendingAdminSession(req){
  const token = getCookie(req,ADMIN_PENDING_COOKIE);
  const separator = token.lastIndexOf('.');

  if(separator<1||!process.env.ADMIN_SESSION_SECRET) return null;

  const body = token.slice(0,separator);
  const supplied = Buffer.from(token.slice(separator+1));
  const expected = Buffer.from(
    crypto.createHmac('sha256',process.env.ADMIN_SESSION_SECRET)
      .update('pending:'+body).digest('base64url')
  );

  if(supplied.length!==expected.length||
     !crypto.timingSafeEqual(supplied,expected)) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(body,'base64url').toString('utf8')
    );

    if(!payload||!payload.userId||!payload.csrf||
       !payload.nonce||payload.expiresAt<=Date.now()) return null;

    if(adminPendingNonces.get(payload.nonce)!==payload.expiresAt) return null;

    const user = readAdminUsers().find(u =>
      u.id===payload.userId &&
      u.enabled &&
      Number(u.sessionVersion||1)===Number(payload.sessionVersion)
    );

    return user
      ? {...payload,username:user.username,role:user.role}
      : null;
  } catch {
    return null;
  }
}

function promotePendingAdminSession(req,res){
  const pending = req.adminSession;

  if(!pending||!pending.nonce) {
    throw new Error('Pending authentication is missing.');
  }

  const users = readAdminUsers();
  const user = users.find(u =>
    u.id===pending.userId &&
    u.enabled &&
    Number(u.sessionVersion||1)===Number(pending.sessionVersion)
  );

  if(!user) throw new Error('The account is no longer available.');

  clearPendingCookie(res,pending);

  const session = {
    userId:user.id,
    username:user.username,
    role:user.role,
    sessionVersion:Number(user.sessionVersion||1),
    csrf:pending.csrf,
    authStage:'verified',
    expiresAt:Date.now()+readAdminSettings().sessionMinutes*60000
  };

  setAdminCookie(res,session);
  return session;
}
function adminReady(){ensureInitialAdmin();return Boolean(readAdminUsers().some(x=>x.enabled&&x.role==='administrator')&&process.env.ADMIN_SESSION_SECRET&&process.env.ADMIN_SESSION_SECRET.length>=32)}
function requireAdmin(req,res,next){const session=req.adminSession||getAdminSession(req);if(!session){let back='/admin';if(req.method==='GET')back=safeAdminReturnPath(req.originalUrl);else{try{const u=new URL(req.get('referer')||'');if(u.host===req.get('host'))back=safeAdminReturnPath(u.pathname+u.search)}catch{}}return res.redirect(303,'/admin?next='+encodeURIComponent(back))}req.adminSession=session;next()}
function requireAdministrator(req,res,next){requireAdmin(req,res,()=>{if(req.adminSession.role!=='administrator')return res.status(403).send('Administrator access is required for this page.');next()})}
function validCsrf(req,res){const p=req.adminSession||getAdminSession(req);if(!p||typeof req.body.csrf!=='string'||req.body.csrf!==p.csrf){res.status(403).send('Your session expired. Please sign in again.');return false}return true}
function safeAnnouncementLink(value){const link=cleanText(value,500);if(!link)return '';if(link.startsWith('/')&&!link.startsWith('//')&&!link.includes('\\'))return link;try{const u=new URL(link);return u.protocol==='https:'?u.toString():null}catch{return null}}
async function verifyAdminTurnstile(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret || !(process.env.TURNSTILE_SITE_KEY || ADMIN_TURNSTILE_SITE_KEY) || !token) return false;
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body, signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && result.action === 'admin_login' &&
      ['toastmasters.net.nz', 'www.toastmasters.net.nz'].includes(result.hostname);
  } catch (error) {
    console.error('Admin Turnstile verification failed:', error.message);
    return false;
  }
}


const adminRecoveryAttempts = new Map();

async function verifyAdminRecoveryTurnstile(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret || !(process.env.TURNSTILE_SITE_KEY || ADMIN_TURNSTILE_SITE_KEY) || !token) return false;
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && result.action === 'admin_recovery' &&
      ['toastmasters.net.nz', 'www.toastmasters.net.nz'].includes(result.hostname);
  } catch (error) {
    console.error('Admin recovery Turnstile verification failed:', error.message);
    return false;
  }
}

function limitAdminRecovery(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown').slice(0, 100);
  const record = adminRecoveryAttempts.get(key);
  if (record && now - record.startedAt < 15 * 60 * 1000) {
    if (record.count >= 3) return false;
    record.count++;
    return true;
  }
  adminRecoveryAttempts.set(key, { startedAt: now, count: 1 });
  if (adminRecoveryAttempts.size > 1000) {
    for (const [k, v] of adminRecoveryAttempts) {
      if (now - v.startedAt >= 15 * 60 * 1000) adminRecoveryAttempts.delete(k);
    }
  }
  return true;
}

function limitAdminLogin(ip) {
  const now = Date.now();
  let record = adminAttempts.get(ip);
  if (!record || now - record.startedAt >= RATE_WINDOW_MS) record = { startedAt: now, count: 0 };
  record.count += 1;
  adminAttempts.set(ip, record);
  return record.count <= 5;
}

app.get('/robots.txt', (req, res) => {
  if (isMaintenanceActive()) return res.set('Retry-After','3600').status(503).type('text/plain').send('Website temporarily unavailable for scheduled maintenance.');
  res.type('text/plain').sendFile(path.join(__dirname, 'robots.txt'));
});

app.get('/sitemap.xml', (req, res) => {
  if (isMaintenanceActive()) return res.set('Retry-After','3600').status(503).type('text/plain').send('Sitemap temporarily unavailable during maintenance.');
  try {
    const sitemapFile = path.join(__dirname, 'sitemap.xml');
    let xml = fs.readFileSync(sitemapFile, 'utf8');

    const eventUrls = getPublicEvents().map(item => {
      const lastmod = item.updatedAt
        ? String(item.updatedAt).slice(0, 10)
        : item.date;

      return [
        '  <url>',
        `    <loc>${escapeXml(eventUrl(item))}</loc>`,
        `    <lastmod>${escapeXml(lastmod)}</lastmod>`,
        '    <changefreq>weekly</changefreq>',
        '    <priority>0.6</priority>',
        '  </url>'
      ].join('\n');
    });

    const publicBlogPosts = blogPublicPosts();
    const latestBlogChange = publicBlogPosts.reduce((latest, post) => {
      const value = post.updatedAt || post.publishedAt || post.publishAt || post.createdAt || '';
      const date = String(value).slice(0, 10);
      const validDate = date.length === 10 && date[4] === '-' && date[7] === '-';
      return validDate && date > latest ? date : latest;
    }, '');
    if (latestBlogChange) {
      const blogListingLoc = '<loc>https://toastmasters.net.nz/blog</loc>';
      const blogListingIndex = xml.indexOf(blogListingLoc);
      if (blogListingIndex >= 0) {
        const lastmodStart = xml.indexOf('<lastmod>', blogListingIndex);
        const lastmodEnd = xml.indexOf('</lastmod>', lastmodStart);
        if (lastmodStart >= 0 && lastmodEnd >= 0) {
          xml = xml.slice(0, lastmodStart + 9) + escapeXml(latestBlogChange) + xml.slice(lastmodEnd);
        }
      }
    }

    const blogUrls = publicBlogPosts.map(post => {
      const value = post.updatedAt || post.publishedAt || post.publishAt || post.createdAt || '';
      const lastmod = String(value).slice(0, 10);
      return ['  <url>', `    <loc>https://toastmasters.net.nz/blog/${encodeURIComponent(post.slug)}</loc>`,
        `    <lastmod>${escapeXml(lastmod)}</lastmod>`, '    <changefreq>monthly</changefreq>',
        '    <priority>0.5</priority>', '  </url>'].join('\n');
    });
    const dynamicUrls = [...eventUrls, ...blogUrls];
    if (dynamicUrls.length && xml.includes('</urlset>')) {
      xml = xml.replace('</urlset>', dynamicUrls.join('\n') + '\n</urlset>');
    }

    res.set('Cache-Control', 'no-store');
    res.type('application/xml').send(xml);
  } catch (error) {
    console.error('Sitemap generation failed:', error);
    res.status(500).type('text/plain').send('Unable to generate sitemap.');
  }
});

app.get(['/health', '/healthz'], (req, res) => {
  res.json({
    status: 'ok',
    application: 'Avon Toastmasters',
    version: '3.1.0'
  });
});

// Contact form submission. The secret key and SMTP credentials stay server-side.
app.post('/api/contact', async (req, res) => {
  if (isMaintenanceActive()) return res.status(503).json({ success:false, message:'The website is temporarily unavailable for maintenance. Please try again later.' });
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let record = contactAttempts.get(ip);

  if (!record || now - record.startedAt >= RATE_WINDOW_MS) {
    record = { startedAt: now, count: 0 };
  }
  record.count += 1;
  contactAttempts.set(ip, record);

  if (record.count > RATE_LIMIT) {
    return res.status(429).json({
      success: false,
      message: 'Too many messages have been sent. Please try again in 15 minutes.'
    });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // Honeypot: bots often fill every field. Return a quiet success without sending.
  if (cleanText(body.website_url, 200)) {
    return res.json({ success: true, message: 'Thank you. Your message has been received.' });
  }

  const name = cleanText(body.name, 100);
  const email = cleanText(body.email, 254).toLowerCase();
  const phone = cleanText(body.phone, 40);

  if (phone && !/^[0-9]+$/.test(phone)) {
    return res.status(400).json({
      success: false,
      message: 'Please enter numbers only in the phone number field. Do not use letters, spaces or symbols.'
    });
  }
  const subject = cleanText(body.subject, 120);
  const message = cleanText(body.message, 5000);
  const token = cleanText(body['cf-turnstile-response'], 4096);

  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!name || name.length < 2 || !emailPattern.test(email) ||
      !subject || subject.length < 3 || !message || message.length < 10) {
    return res.status(400).json({
      success: false,
      message: 'Please check your name, email address, subject and message, then try again.'
    });
  }

  if (!process.env.TURNSTILE_SECRET_KEY) {
    console.error('Contact form unavailable: TURNSTILE_SECRET_KEY is not configured.');
    return res.status(503).json({
      success: false,
      message: 'The contact form is temporarily unavailable. Please email hello@toastmasters.net.nz.'
    });
  }

  const verified = await verifyTurnstile(token, ip);
  if (!verified) {
    return res.status(400).json({
      success: false,
      message: 'Please complete the security check and try again.'
    });
  }

  const smtpUser = process.env.SMTP_USER;
  const smtpPass = process.env.SMTP_PASS;
  const recipients = [...new Set([CLUB_NOTIFICATION_EMAIL, ...readAdminSettings().emailNotifications.contactRecipients])];

  if (!smtpUser || !smtpPass) {
    console.error('Contact form unavailable: SMTP_USER or SMTP_PASS is not configured.');
    return res.status(503).json({
      success: false,
      message: 'The contact form is temporarily unavailable. Please email hello@toastmasters.net.nz.'
    });
  }

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.fastmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      secure: true,
      auth: { user: smtpUser, pass: smtpPass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000
    });

    const submittedAt = new Date();
    const submittedDateNZ = new Intl.DateTimeFormat('en-NZ', {
      timeZone: 'Pacific/Auckland', day: '2-digit', month: '2-digit', year: 'numeric'
    }).format(submittedAt);
    const submittedTimeNZ = new Intl.DateTimeFormat('en-NZ', {
      timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit', hour12: true
    }).format(submittedAt).replace(/\s/g, '').toLowerCase();
    const fields = [
      ['Name', name],
      ['Email', email],
      ['Phone', phone || 'Not provided'],
      ['Subject', subject],
      ['Message', message]
    ];
    const escapeEmailHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
    const htmlRows = fields.map(([label, value]) =>
      '<tr><th align="left" style="padding:11px 14px;border-bottom:1px solid #e6ecef;background:#f5f8f9;color:#526671;font-size:13px;width:36%;vertical-align:top;">' +
      escapeEmailHtml(label) + '</th><td style="padding:11px 14px;border-bottom:1px solid #e6ecef;color:#152a36;font-size:14px;vertical-align:top;white-space:pre-wrap;overflow-wrap:anywhere;">' +
      escapeEmailHtml(value) + '</td></tr>'
    ).join('');

    await transporter.sendMail({
      from: { name: 'Avon Toastmasters Website', address: 'contact@toastmasters.net.nz' },
      to: recipients,
      replyTo: { name, address: email },
      subject: 'New contact form enquiry – ' + subject,
      text: [
        'NEW AVON TOASTMASTERS WEBSITE ENQUIRY',
        '',
        ...fields.map(([label, value]) => label + ': ' + value),
        '',
        'Submitted: ' + submittedDateNZ + ' at ' + submittedTimeNZ + ' (New Zealand time)'
      ].join('\n'),
      html: '<div style="margin:0;padding:28px 12px;background:#f3f6f7;font-family:Arial,sans-serif;color:#152a36;">' +
        '<div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #dce4e7;border-radius:12px;overflow:hidden;">' +
        '<div style="padding:24px 26px;background:#004165;color:#ffffff;"><div style="font-size:12px;font-weight:bold;letter-spacing:2px;">AVON TOASTMASTERS</div>' +
        '<h1 style="margin:12px 0 4px;font-size:22px;line-height:1.3;">New contact form enquiry</h1>' +
        '<p style="margin:0;color:#e5eef2;font-size:14px;">A visitor has sent a message through the website.</p></div>' +
        '<div style="padding:22px 26px;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">' +
        htmlRows + '</table><p style="margin:20px 0 0;padding-top:14px;border-top:1px solid #e6ecef;color:#647780;font-size:12px;">' +
        '<strong>Submitted:</strong> ' + escapeEmailHtml(submittedDateNZ) + ' at ' + escapeEmailHtml(submittedTimeNZ) +
        ' (New Zealand time)</p></div></div></div>'
    });

    await transporter.close();
    return res.json({
      success: true,
      message: 'Thank you! Your message has been sent to Avon Toastmasters.'
    });
  } catch (error) {
    console.error('Contact email delivery failed:', error.message);
    return res.status(502).json({
      success: false,
      message: 'We could not send your message just now. Please try again or email hello@toastmasters.net.nz.'
    });
  }
});



/* Avon Toastmasters blog: JSON-backed posts and moderated visitor comments. */
const blogDataFile = path.join(__dirname, 'data', 'blog.json');
const blogCommentAttempts = new Map();
function readBlogData() {
  try { const data = JSON.parse(fs.readFileSync(blogDataFile, 'utf8')); return { posts: Array.isArray(data.posts) ? data.posts : [], comments: Array.isArray(data.comments) ? data.comments : [] }; }
  catch { return { posts: [], comments: [] }; }
}
function writeBlogData(data) {
  fs.mkdirSync(path.dirname(blogDataFile), { recursive: true, mode: 0o750 });
  const tmp = blogDataFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o640 });
  fs.renameSync(tmp, blogDataFile);
}
function sanitiseBlogHtml(value) {
  const source = typeof value === 'string' ? value.slice(0, 30000) : '';
  return sanitizeHtml(source, {
    allowedTags: ['h1','h2','h3','h4','p','br','strong','b','em','i','u','s','strike','ul','ol','li','blockquote','a','span','div','hr','table','thead','tbody','tr','th','td','pre','code','img','iframe'],
    allowedAttributes: {
      a: ['href','name','target','rel'],
      img: ['src','alt','width','height','style'],
      iframe: ['src','title','width','height','allow','allowfullscreen'],
      span: ['style','class'],
      li: ['class'],
      p: ['style'],
      div: ['style'],
      th: ['colspan','rowspan'],
      td: ['colspan','rowspan']
    },
    allowedStyles: {
      '*': {
        'text-align': [/^(left|right|center|justify)$/],
        'color': [/^#[0-9a-fA-F]{3,8}$/],
        'background-color': [/^#[0-9a-fA-F]{3,8}$/],
        'width': [/^(?:[0-9]{1,3}%|[0-9]{1,4}px)$/],
        'height': [/^(?:auto|[0-9]{1,4}px)$/]
      }
    },
    allowedSchemes: ['http','https','mailto'],
    allowedIframeHostnames: ['www.youtube.com','youtube.com','www.youtube-nocookie.com'],
    allowedClasses: { span: ['ql-font-arial','ql-font-georgia','ql-font-tahoma','ql-font-verdana','ql-size-small','ql-size-large','ql-size-huge'], li: ['ql-indent-1','ql-indent-2','ql-indent-3','ql-indent-4','ql-indent-5','ql-indent-6','ql-indent-7','ql-indent-8'] },
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }, true)
    },
    disallowedTagsMode: 'discard'
  }).trim();
}
function blogSlug(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/g, '');
}
function blogPostIsPublic(post, now = Date.now()) {
  if (!post || !post.title || !post.slug) return false;
  if (!['published', 'scheduled'].includes(post.status)) return false;

  // Never expose a post before its intended publication time, even if it was
  // accidentally saved with status="published" instead of "scheduled".
  const publicationDates = [post.publishAt, post.publishedAt].filter(Boolean);
  if (post.status === 'scheduled' && !post.publishAt) return false;
  for (const publicationDate of publicationDates) {
    const publishTime = Date.parse(publicationDate);
    if (!Number.isFinite(publishTime) || publishTime > now) return false;
  }

  return post.status === 'published' || Boolean(post.publishAt);
}
function blogPostTimestamp(post) {
  const value = post.publishedAt || post.publishAt || post.createdAt || post.updatedAt || '';
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}
function blogPublicPosts() {
  const now = Date.now();
  return readBlogData().posts.filter(post => blogPostIsPublic(post, now))
    .sort((a, b) => blogPostTimestamp(b) - blogPostTimestamp(a));
}
function nzLocalDateTimeToIso(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return '';
  const [, year, month, day, hour, minute] = match;
  const desired = Date.UTC(+year, +month - 1, +day, +hour, +minute);
  const offsetAt = instant => {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone:'Pacific/Auckland', timeZoneName:'longOffset' }).formatToParts(new Date(instant));
    const zone = parts.find(part => part.type === 'timeZoneName')?.value || 'GMT+00:00';
    const offset = /GMT([+-])(\d{2}):(\d{2})/.exec(zone);
    return offset ? (offset[1] === '+' ? 1 : -1) * (+offset[2] * 60 + +offset[3]) : 0;
  };
  let instant = desired - offsetAt(desired) * 60000;
  instant = desired - offsetAt(instant) * 60000;
  const check = new Intl.DateTimeFormat('en-CA', { timeZone:'Pacific/Auckland', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }).formatToParts(new Date(instant));
  const actual = Object.fromEntries(check.map(part => [part.type, part.value]));
  if (actual.year !== year || actual.month !== month || actual.day !== day || actual.hour !== hour || actual.minute !== minute) return '';
  return new Date(instant).toISOString();
}
function blogDate(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat('en-NZ',{dateStyle:'long',timeZone:'Pacific/Auckland'}).format(d);
}
function blogDateTime(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat('en-NZ',{
    dateStyle:'long',timeStyle:'short',timeZone:'Pacific/Auckland'
  }).format(d) + ' NZ time';
}
const blogCommentWindow = 15 * 60 * 1000;
function blogCommentAllowed(ip) {
  const now = Date.now(), key = String(ip || 'unknown');
  let r = blogCommentAttempts.get(key);
  if (!r || now-r.startedAt >= blogCommentWindow) r = { startedAt: now, count: 0 };
  r.count++; blogCommentAttempts.set(key,r);
  if (blogCommentAttempts.size > 1000) for (const [k,v] of blogCommentAttempts) if (now-v.startedAt >= blogCommentWindow) blogCommentAttempts.delete(k);
  return r.count <= 3;
}
// Apply maintenance mode and shared header state to the blog routes, which are registered before the site-wide page middleware.
app.use('/blog', (req, res, next) => {
  const maintenanceMode = isMaintenanceActive();
  res.locals.announcement = getPublicAnnouncement();
  res.locals.maintenanceMode = maintenanceMode;
  if (!maintenanceMode) return next();

  const session = getAdminSession(req);
  const eligibleAdmin = session && session.authStage === 'verified' &&
    readAdminUsers().find(user =>
      user.id === session.userId &&
      user.enabled &&
      user.role === 'administrator' &&
      !user.mustChangePassword
    );
  if (eligibleAdmin) {
    res.locals.maintenancePreview = true;
    return next();
  }

  const maintenance = readAdminSettings().maintenance;
  res.set('Retry-After', '3600')
    .set('X-Robots-Tag', 'noindex, nofollow')
    .set('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(503).type('text/plain').send('The website is temporarily unavailable for maintenance.');
  }
  return res.status(503).render('maintenance', { maintenance });
});

app.get('/blog', (req,res) => {
  const posts = blogPublicPosts();
  res.render('blog/index',{posts,blogDate,blogDateTime,announcement:getPublicAnnouncement(),notice:req.query.comment==='sent'?'Thanks—your comment has been submitted and will appear after moderation.':''});
});
app.get('/admin/blog/preview/:id', requireAdmin, (req,res) => {
  const data=readBlogData();
  const post=data.posts.find(item => item.id === req.params.id);
  if (!post) return res.status(404).send('Blog article not found.');
  post.body=sanitiseBlogHtml(post.body);
  res.set('Cache-Control','no-store');
  res.render('blog/post',{post,comments:[],blogDate,blogDateTime,announcement:getPublicAnnouncement(),error:'',notice:'',preview:true});
});
app.get('/blog/:slug', (req,res,next) => {
  const data=readBlogData(), post=data.posts.find(p=>p.slug===req.params.slug && blogPostIsPublic(p));
  if (!post) return next();
  const comments=data.comments.filter(c=>c.postId===post.id && c.status==='approved').sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
  post.body=sanitiseBlogHtml(post.body);
  res.render('blog/post',{post,comments,blogDate,blogDateTime,announcement:getPublicAnnouncement(),error:req.query.error==='1'?'Please check the form and try again.':'',notice:req.query.comment==='sent'?'Thanks—your comment is awaiting moderation.':''});
});
app.post('/blog/:slug/comments', async (req,res) => {
  const data=readBlogData(),post=data.posts.find(p=>p.slug===req.params.slug&&blogPostIsPublic(p));
  if (!post) return res.sendStatus(404);
  const ip=req.ip||req.socket.remoteAddress||'unknown';
  if (!blogCommentAllowed(ip)) return res.status(429).send('Too many comments. Please wait 15 minutes before trying again.');
  if (cleanText(req.body.website_url,200)) return res.redirect(303,'/blog/'+encodeURIComponent(post.slug)+'?comment=sent');
  const name=cleanText(req.body.name,80), email=cleanText(req.body.email,254).toLowerCase(), body=cleanMultilineText(req.body.body,2000);
  if(name.length<2||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||body.length<8) return res.redirect(303,'/blog/'+encodeURIComponent(post.slug)+'?error=1');
  const token=cleanText(req.body['cf-turnstile-response'],4096);
  if(!process.env.TURNSTILE_SECRET_KEY||!token) return res.status(400).send('Please complete the Cloudflare security check and try again.');
  const verified=await verifyTurnstile(token,ip,'blog_comment');
  if(!verified) return res.status(400).send('The security check could not be verified. Please refresh the page and try again.');
  const comment={id:crypto.randomUUID(),postId:post.id,name,email,body,status:'pending',createdAt:new Date().toISOString()};
  data.comments.push(comment);
  writeBlogData(data);
  const reviewUrl='https://toastmasters.net.nz/admin/blog#comments';
  const articleUrl='https://toastmasters.net.nz/blog/'+encodeURIComponent(post.slug);
  const smtpUser=process.env.SMTP_USER,smtpPass=process.env.SMTP_PASS;
  if(smtpUser&&smtpPass){
    let transporter;
    try{
      transporter=nodemailer.createTransport({host:process.env.SMTP_HOST||'smtp.fastmail.com',port:Number(process.env.SMTP_PORT||465),secure:true,auth:{user:smtpUser,pass:smtpPass},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000});
      const escapeEmail=value=>String(value||'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
      await transporter.sendMail({
        from:{name:'Avon Toastmasters Blog',address:'blog@toastmasters.net.nz'},
        to:'hello@toastmasters.net.nz',
        replyTo:{name,address:email},
        subject:'New blog comment awaiting approval: '+post.title,
        text:['A new comment has been submitted and is waiting for moderation.','','Article: '+post.title,articleUrl,'','Name: '+name,'Email: '+email,'','Comment:',body,'','Review and approve or reject this comment in the admin panel:',reviewUrl].join('\n'),
        html:'<p>A new comment has been submitted and is waiting for moderation.</p><p><strong>Article:</strong> <a href="'+articleUrl+'">'+escapeEmail(post.title)+'</a></p><p><strong>Name:</strong> '+escapeEmail(name)+'<br><strong>Email:</strong> '+escapeEmail(email)+'</p><blockquote style="white-space:pre-wrap">'+escapeEmail(body)+'</blockquote><p><a href="'+reviewUrl+'" style="display:inline-block;padding:12px 18px;background:#004165;color:#fff;text-decoration:none;border-radius:5px">Review and approve comment</a></p>'
      });
    }catch(error){console.error('Blog comment notification email failed:',error.message);}
    finally{if(transporter)transporter.close();}
  }else{
    console.error('Blog comment notification email not sent: SMTP_USER or SMTP_PASS is not configured.');
  }
  res.redirect(303,'/blog/'+encodeURIComponent(post.slug)+'?comment=sent');
});

/* Private webmaster dashboard. It is not linked publicly or listed in the sitemap. */
app.use('/admin', (req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Cache-Control', 'no-store');
  res.locals.adminSessionMinutes = readAdminSettings().sessionMinutes;
  next();
});
app.use('/admin', (req, res, next) => {
  const currentPath = req.originalUrl.split('?')[0];
  let session = getAdminSession(req);

  if (session) {
    const user = readAdminUsers().find(u => u.id === session.userId);

    if (!user) {
      clearAdminCookie(res);
      return res.redirect(303,'/admin');
    }

    let stage = session.authStage;

    if (user.mustChangePassword) stage = 'first_login';
    else if (user.twoFactorSecret && stage !== 'verified') stage = 'two_factor';
    else if (!user.twoFactorSecret && stage !== 'verified') stage = 'setup';

    if (stage !== 'verified') {
      clearAdminCookie(res);
      session = setPendingCookie(res,{
        userId:session.userId,
        username:user.username,
        role:user.role,
        sessionVersion:Number(user.sessionVersion||1),
        csrf:session.csrf,
        authStage:stage
      });
    } else {
      session.expiresAt = Date.now()+readAdminSettings().sessionMinutes*60000;
      setAdminCookie(res,session);
      req.adminSession = session;
      res.locals.adminUserKey = session.userId;
      return next();
    }
  }

  if (!session) session = getPendingAdminSession(req);

  if (!session) return next();

  const user = readAdminUsers().find(u =>
    u.id===session.userId &&
    u.enabled &&
    Number(u.sessionVersion||1)===Number(session.sessionVersion)
  );

  if (!user) {
    clearPendingCookie(res,session);
    return res.redirect(303,'/admin');
  }

  req.adminSession = session;
  res.locals.adminUserKey = session.userId;

  if (user.mustChangePassword) {
    if (!['/admin/first-login','/admin/logout'].includes(currentPath)) {
      return res.redirect(303,'/admin/first-login');
    }
    return next();
  }

  if (session.authStage === 'two_factor') {
    if (!['/admin/2fa/verify','/admin/logout'].includes(currentPath)) {
      return res.redirect(303,'/admin/2fa/verify');
    }
    return next();
  }

  if (session.authStage === 'setup') {
    if (![
      '/admin/2fa/setup',
      '/admin/2fa/activate',
      '/admin/2fa/skip',
      '/admin/logout'
    ].includes(currentPath)) {
      return res.redirect(303,'/admin/2fa/setup');
    }
    return next();
  }

  return res.redirect(303,'/admin');
});;

function renderAdminForgotPassword(res, status = 200, error = '', sent = false) {
  return res.status(status).render('admin/forgot-password', {
    error,
    sent,
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || ADMIN_TURNSTILE_SITE_KEY || ''
  });
}

function findAdminResetUser(token, users) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 200) return null;
  const supplied = crypto.createHash('sha256').update(token).digest();
  for (const user of users) {
    if (String(user.username || '').toLowerCase() === 'webmaster') continue;

    const stored = user.resetTokenHash;
    if (!/^[a-f0-9]{64}$/i.test(String(stored || ''))) continue;
    const expected = Buffer.from(stored, 'hex');
    if (expected.length === supplied.length &&
        crypto.timingSafeEqual(expected, supplied) &&
        Number(user.resetTokenExpiresAt) > Date.now() &&
        user.enabled) return user;
  }
  return null;
}

app.get('/admin/forgot-password', (req, res) => {
  renderAdminForgotPassword(res);
});

app.post('/admin/forgot-password', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';

  if (!limitAdminRecovery(ip)) {
    return renderAdminForgotPassword(res, 200, '', true);
  }

  const challenge = cleanText(req.body['cf-turnstile-response'], 4096);
  if (!await verifyAdminRecoveryTurnstile(challenge, ip)) {
    return renderAdminForgotPassword(res, 400, 'Please complete the security check and try again.');
  }

  const email = cleanText(req.body.email, 254).toLowerCase();
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  if (!emailPattern.test(email)) {
    return renderAdminForgotPassword(res, 400, 'Please enter a valid email address.');
  }

  if (emailPattern.test(email)) {
    const users = readAdminUsers();
    const user = users.find(u =>
      u.enabled &&
      String(u.username || '').toLowerCase() !== 'webmaster' &&
      String(u.email || '').toLowerCase() === email
    );

    if (user) {
      const token = crypto.randomBytes(32).toString('base64url');
      user.resetTokenHash = crypto.createHash('sha256').update(token).digest('hex');
      user.resetTokenExpiresAt = Date.now() + 30 * 60 * 1000;
      writeAdminUsers(users);

      const smtpUser = process.env.SMTP_USER;
      const smtpPass = process.env.SMTP_PASS;

      if (smtpUser && smtpPass) {
        let transporter;
        try {
          transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.fastmail.com',
            port: Number(process.env.SMTP_PORT || 465),
            secure: true,
            auth: { user: smtpUser, pass: smtpPass },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 15000
          });

          const resetUrl = 'https://toastmasters.net.nz/admin/reset-password?token=' +
            encodeURIComponent(token);

          await transporter.sendMail({
            from: { name: 'Avon Toastmasters Website', address: 'noreply@toastmasters.net.nz' },
            to: user.email,
            subject: 'Reset your Avon Toastmasters website password',
            text: [
              'A password reset was requested for your Avon Toastmasters website administrator account.',
              '',
              'Use the following link to choose a new password:',
              resetUrl,
              '',
              'This link expires in 30 minutes and can only be used once.',
              'If you did not request this reset, you can safely ignore this email.',
              '',
              'For security, no password is included in this email.'
            ].join('\n')
          });
        } catch (error) {
          console.error('Admin password recovery email failed:', error.message);
          delete user.resetTokenHash;
          delete user.resetTokenExpiresAt;
          writeAdminUsers(users);
        } finally {
          if (transporter) {
            try { transporter.close(); } catch {}
          }
        }
      } else {
        console.error('Admin password recovery unavailable: SMTP credentials are not configured.');
        delete user.resetTokenHash;
        delete user.resetTokenExpiresAt;
        writeAdminUsers(users);
      }
    }
  }

  // Identical response for existing and non-existing email addresses.
  return renderAdminForgotPassword(res, 200, '', true);
});

app.get('/admin/reset-password', (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const user = findAdminResetUser(token, readAdminUsers());

  if (!user) {
    return res.status(400).render('admin/reset-password', {
      token: '',
      error: 'This password reset link is invalid or has expired. Please request a new one.',
      invalid: true
    });
  }

  return res.render('admin/reset-password', {
    token,
    error: '',
    invalid: false
  });
});

app.post('/admin/reset-password', async (req, res) => {
  const token = typeof req.body.token === 'string' ? req.body.token : '';
  const users = readAdminUsers();
  const user = findAdminResetUser(token, users);

  const fail = message => res.status(400).render('admin/reset-password', {
    token: user ? token : '',
    error: message,
    invalid: !user
  });

  if (!user) {
    return fail('This password reset link is invalid or has expired. Please request a new one.');
  }

  const password = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
  const confirmation = typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';

  if (password.length < 12) {
    return fail('Your new password must be at least 12 characters long.');
  }
  if (password !== confirmation) {
    return fail('The new passwords do not match.');
  }

  user.passwordHash = await hashAdminPassword(password);
  user.sessionVersion = Number(user.sessionVersion || 1) + 1;
  user.updatedAt = new Date().toISOString();
  delete user.resetTokenHash;
  delete user.resetTokenExpiresAt;
  writeAdminUsers(users);

  return res.redirect(303, '/admin?reset=1');
});

function safeAdminReturnPath(value) {
  const candidate = typeof value === 'string' ? value : '';
  return (candidate === '/admin' || candidate.startsWith('/admin?') || candidate.startsWith('/admin/')) && !candidate.startsWith('//') && !candidate.includes('\\') && !candidate.startsWith('/admin/login') ? candidate : '/admin';
}

/* ================= ADMIN TWO-FACTOR AUTHENTICATION ================= */

const adminTwoFactorAttempts = new Map();

function allowTwoFactorAttempt(key) {
  const now = Date.now();
  const record = adminTwoFactorAttempts.get(key);

  if (!record || now - record.startedAt > 15 * 60 * 1000) {
    adminTwoFactorAttempts.set(key, { startedAt: now, count: 1 });
    return true;
  }

  if (record.count >= 5) return false;

  record.count++;
  return true;
}

function twoFactorUser(req) {
  return readAdminUsers().find(u =>
    u.id === req.adminSession.userId &&
    u.enabled &&
    Number(u.sessionVersion || 1) === Number(req.adminSession.sessionVersion)
  );
}

app.get('/admin/2fa/setup', requireAdmin, async (req, res) => {
  const users = readAdminUsers();
  const user = users.find(u => u.id === req.adminSession.userId);

  if (!user || user.twoFactorSecret) {
    return res.redirect(303, '/admin');
  }

  try {
    if (
      !user.twoFactorPendingSecret ||
      Number(user.twoFactorPendingExpiresAt) < Date.now()
    ) {
      const setup = Admin2FA.generateAuthenticator(user.username);

      user.twoFactorPendingSecret = Admin2FA.encryptSecret(setup.secret);
      user.twoFactorPendingExpiresAt = Date.now() + 10 * 60 * 1000;

      writeAdminUsers(users);
    }

    const secret = Admin2FA.decryptSecret(user.twoFactorPendingSecret);

    const uri = new (require('otpauth').TOTP)({
      issuer: 'Avon Toastmasters',
      label: user.username,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: require('otpauth').Secret.fromHex(secret)
    }).toString();

    const qrCode = await Admin2FA.createQrCode(uri);

    res.render('admin/2fa-setup', {
      username: user.username,
      csrf: req.adminSession.csrf,
      qrCode,
      secret,
      skips: Number(user.twoFactorSetupSkips || 0),
      canSkip: Number(user.twoFactorSetupSkips || 0) < 3,
      error: req.query.invalid === '1'
        ? 'That code was not valid. Please check your authenticator app and try again.'
        : ''
    });
  } catch (error) {
    console.error('Authenticator setup failed:', error.message);
    res.status(503).send('Authenticator setup is temporarily unavailable. Please contact the website administrator.');
  }
});

app.post('/admin/2fa/activate', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = req.adminSession.userId + ':' + ip;

  if (!allowTwoFactorAttempt(key)) {
    return res.status(429).send('Too many verification attempts. Please wait 15 minutes.');
  }

  const users = readAdminUsers();
  const user = users.find(u => u.id === req.adminSession.userId);

  if (
    !user ||
    user.twoFactorSecret ||
    !user.twoFactorPendingSecret ||
    Number(user.twoFactorPendingExpiresAt) < Date.now()
  ) {
    return res.status(400).send('Your authenticator setup has expired. Please start again.');
  }

  let secret;

  try {
    secret = Admin2FA.decryptSecret(user.twoFactorPendingSecret);
  } catch {
    return res.status(500).send('The authenticator setup could not be verified.');
  }

  if (!Admin2FA.verifyAuthenticator(secret, req.body.code)) {
    return res.redirect(303, '/admin/2fa/setup?invalid=1');
  }

  const recoveryCodes = Admin2FA.generateRecoveryCodes(10);

  user.twoFactorSecret = user.twoFactorPendingSecret;
  user.twoFactorEnabledAt = new Date().toISOString();
  user.twoFactorRecoveryHashes = recoveryCodes.map(Admin2FA.hashRecoveryCode);

  // Invalidate every previously issued session for this account.
  user.sessionVersion = Number(user.sessionVersion || 1) + 1;
  req.adminSession.sessionVersion = user.sessionVersion;

  delete user.twoFactorPendingSecret;
  delete user.twoFactorPendingExpiresAt;

  writeAdminUsers(users);

  adminTwoFactorAttempts.delete(key);

  let session;

  if (req.adminSession.nonce) {
    // Initial login: promote the pending session only after successful setup.
    session = promotePendingAdminSession(req, res);
  } else {
    // My Account setup: refresh the existing authenticated session after
    // incrementing the account's session version.
    session = {
      ...req.adminSession,
      sessionVersion: Number(user.sessionVersion),
      authStage: 'verified',
      expiresAt: Date.now() + readAdminSettings().sessionMinutes * 60000
    };

    setAdminCookie(res, session);
  }

  res.render('admin/2fa-recovery', {
    username: user.username,
    csrf: session.csrf,
    recoveryCodes
  });
});

app.post('/admin/2fa/skip', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;

  const users = readAdminUsers();
  const user = users.find(u => u.id === req.adminSession.userId);

  if (!user || user.twoFactorSecret) {
    return res.redirect(303, '/admin');
  }

  const skips = Number(user.twoFactorSetupSkips || 0);

  if (skips >= 3) {
    return res.status(403).send('Authenticator setup is now compulsory. Please complete setup before continuing.');
  }

  user.twoFactorSetupSkips = skips + 1;
  user.twoFactorLastSkippedAt = new Date().toISOString();

  writeAdminUsers(users);

  promotePendingAdminSession(req,res);

  res.redirect(303, '/admin');
});

app.get('/admin/2fa/verify', requireAdmin, (req, res) => {
  if (!req.adminSession.nonce || req.adminSession.authStage !== 'two_factor') {
    return res.redirect(303, '/admin');
  }

  const user = twoFactorUser(req);

  if (!user || !user.twoFactorSecret) {
    return res.redirect(303, '/admin/2fa/setup');
  }

  res.render('admin/2fa-verify', {
    username: user.username,
    csrf: req.adminSession.csrf,
    error: ''
  });
});

app.post('/admin/2fa/verify', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;

  if (!req.adminSession.nonce || req.adminSession.authStage !== 'two_factor') {
    return res.status(403).send('A pending two-factor sign-in is required.');
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = req.adminSession.userId + ':' + ip;

  if (!allowTwoFactorAttempt(key)) {
    return res.status(429).send('Too many verification attempts. Please wait 15 minutes.');
  }

  const users = readAdminUsers();
  const user = users.find(u => u.id === req.adminSession.userId);

  if (!user || !user.twoFactorSecret) {
    return res.redirect(303, '/admin/2fa/setup');
  }

  let verified = false;

  try {
    const secret = Admin2FA.decryptSecret(user.twoFactorSecret);
    verified = Admin2FA.verifyAuthenticator(secret, req.body.code);
  } catch (error) {
    console.error('Authenticator verification error:', error.message);
  }

  if (!verified && typeof req.body.recoveryCode === 'string' && req.body.recoveryCode.trim()) {
    const hashes = Array.isArray(user.twoFactorRecoveryHashes)
      ? user.twoFactorRecoveryHashes
      : [];

    const index = Admin2FA.verifyRecoveryCode(req.body.recoveryCode, hashes);

    if (index >= 0) {
      hashes.splice(index, 1);
      user.twoFactorRecoveryHashes = hashes;
      writeAdminUsers(users);
      verified = true;
    }
  }

  if (!verified) {
    return res.status(401).render('admin/2fa-verify', {
      username: user.username,
      csrf: req.adminSession.csrf,
      error: 'The authenticator code or recovery code was incorrect.'
    });
  }

  adminTwoFactorAttempts.delete(key);

  promotePendingAdminSession(req,res);

  res.redirect(303, '/admin');
});

/* ================= END TWO-FACTOR AUTHENTICATION ================= */

app.get('/admin',(req,res)=>{if(!adminReady())return res.status(503).send('Admin accounts are not configured. Check the initial administrator environment settings.');const u=req.adminSession||getAdminSession(req);if(!u)return res.render('admin/login',{error:'',next:safeAdminReturnPath(req.query.next),turnstileSiteKey:process.env.TURNSTILE_SITE_KEY||'',resetSuccess:req.query.reset==='1'});res.render('admin/dashboard-home',{username:u.username,role:u.role,csrf:u.csrf,announcementCount:expireAnnouncements(readAnnouncements()).length,eventCount:readEvents().length,mediaCount:listMediaFiles().length,userCount:u.role==='administrator'?readAdminUsers().length:null,maintenanceStatus:maintenanceStatus()})});
app.get('/admin/announcements',requireAdmin,(req,res)=>{const u=req.adminSession,announcements=expireAnnouncements(readAnnouncements());res.render('admin/dashboard',{username:u.username,role:u.role,csrf:u.csrf,announcements,editing:announcements.find(x=>x.id===req.query.edit)||null,saved:req.query.saved==='1',uploadedImage:safeAnnouncementImage(req.query.image),nowNZ:nzDateTime(),error:''})});

function renderAdminAccount(req, res, error = '', status = 200) {
  const user = readAdminUsers().find(x => x.id === req.adminSession.userId);
  if (!user) return res.redirect(303, '/admin');

  res.status(status).render('admin/account', {
    username: user.username,
    role: user.role,
    csrf: req.adminSession.csrf,
    saved: req.query.saved || '',
    error,
    twoFactorEnabled: Boolean(user.twoFactorSecret),
    recoveryCount: Array.isArray(user.twoFactorRecoveryHashes)
      ? user.twoFactorRecoveryHashes.length
      : 0
  });
}

async function verifyAccountTwoFactor(req, user, key) {
  if (!allowTwoFactorAttempt(key)) {
    return { ok: false, status: 429, error: 'Too many security verification attempts. Please wait 15 minutes.' };
  }

  const password = typeof req.body.currentPassword === 'string'
    ? req.body.currentPassword
    : '';

  let passwordValid = false;
  try {
    passwordValid = await verifyPasswordHash(password, user.passwordHash);
  } catch {}

  if (!passwordValid) {
    return { ok: false, status: 401, error: 'Your current password was incorrect.' };
  }

  let verified = false;

  const code = typeof req.body.authenticatorCode === 'string'
    ? req.body.authenticatorCode
    : '';

  if (code) {
    try {
      const secret = Admin2FA.decryptSecret(user.twoFactorSecret);
      verified = Admin2FA.verifyAuthenticator(secret, code);
    } catch (error) {
      console.error('Account 2FA verification error:', error.message);
    }
  }

  // A recovery code may be used instead of an authenticator code.
  if (!verified) {
    const recoveryCode = typeof req.body.recoveryCode === 'string'
      ? req.body.recoveryCode
      : '';

    if (recoveryCode.trim()) {
      const hashes = Array.isArray(user.twoFactorRecoveryHashes)
        ? user.twoFactorRecoveryHashes
        : [];

      const index = Admin2FA.verifyRecoveryCode(recoveryCode, hashes);

      if (index >= 0) {
        hashes.splice(index, 1);
        user.twoFactorRecoveryHashes = hashes;
        verified = true;
      }
    }
  }

  if (!verified) {
    return { ok: false, status: 401, error: 'The authenticator code or recovery code was incorrect.' };
  }

  adminTwoFactorAttempts.delete(key);
  return { ok: true };
}

app.get('/admin/account', requireAdmin, (req, res) => {
  renderAdminAccount(req, res);
});

app.post('/admin/account/2fa/recovery', requireAdmin, async (req, res) => {
  if (!validCsrf(req, res)) return;

  const users = readAdminUsers();
  const user = users.find(x => x.id === req.adminSession.userId);

  if (!user || !user.twoFactorSecret) {
    return res.status(400).send('Authenticator two-factor authentication is not enabled.');
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = 'account:' + user.id + ':' + ip;
  const result = await verifyAccountTwoFactor(req, user, key);

  if (!result.ok) {
    return renderAdminAccount(req, res, result.error, result.status);
  }

  const recoveryCodes = Admin2FA.generateRecoveryCodes(10);
  user.twoFactorRecoveryHashes = recoveryCodes.map(Admin2FA.hashRecoveryCode);
  user.updatedAt = new Date().toISOString();

  writeAdminUsers(users);

  return res.render('admin/2fa-recovery', {
    username: user.username,
    csrf: req.adminSession.csrf,
    recoveryCodes
  });
});

app.post('/admin/account/2fa/disable', requireAdmin, async (req, res) => {
  if (!validCsrf(req, res)) return;

  const users = readAdminUsers();
  const user = users.find(x => x.id === req.adminSession.userId);

  if (!user || !user.twoFactorSecret) {
    return res.status(400).send('Authenticator two-factor authentication is not enabled.');
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = 'account:' + user.id + ':' + ip;
  const result = await verifyAccountTwoFactor(req, user, key);

  if (!result.ok) {
    return renderAdminAccount(req, res, result.error, result.status);
  }

  delete user.twoFactorSecret;
  delete user.twoFactorEnabledAt;
  delete user.twoFactorRecoveryHashes;
  delete user.twoFactorPendingSecret;
  delete user.twoFactorPendingExpiresAt;

  // Require fresh authenticator enrolment at the next login.
  // Three skips means setup cannot be postponed.
  user.twoFactorSetupSkips = 3;
  user.twoFactorLastSkippedAt = new Date().toISOString();

  // Invalidate every previously issued session for this account.
  user.sessionVersion = Number(user.sessionVersion || 1) + 1;
  user.updatedAt = new Date().toISOString();

  writeAdminUsers(users);

  clearAdminCookie(res);
  clearPendingCookie(res, getPendingAdminSession(req));

  return res.redirect(303, '/admin');
});
app.post('/admin/account/password',requireAdmin,async(req,res)=>{if(!validCsrf(req,res))return;const users=readAdminUsers(),u=users.find(x=>x.id===req.adminSession.userId),cur=typeof req.body.currentPassword==='string'?req.body.currentPassword:'',pw=typeof req.body.newPassword==='string'?req.body.newPassword:'',confirm=typeof req.body.confirmPassword==='string'?req.body.confirmPassword:'';const fail=error=>renderAdminAccount(req,res,error,400);if(!u||!await verifyPasswordHash(cur,u.passwordHash))return fail('Your current password was incorrect.');if(pw.length<12)return fail('Your new password must be at least 12 characters long.');if(pw!==confirm)return fail('The new passwords do not match.');u.passwordHash=await hashAdminPassword(pw);u.sessionVersion=Number(u.sessionVersion||1)+1;u.updatedAt=new Date().toISOString();writeAdminUsers(users);clearAdminCookie(res);res.redirect(303,'/admin')});
app.get('/admin/users',requireAdministrator,(req,res)=>res.render('admin/users',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,users:readAdminUsers().sort((a,b)=>a.createdAt.localeCompare(b.createdAt)),error:'',saved:req.query.saved==='1'}));
app.post('/admin/users/create',requireAdministrator,async(req,res)=>{if(!validCsrf(req,res))return;const username=cleanText(req.body.username,40),email=cleanText(req.body.email,254).toLowerCase(),password=typeof req.body.password==='string'?req.body.password:'',role=req.body.role==='administrator'?'administrator':'editor',users=readAdminUsers(),fail=error=>res.status(400).render('admin/users',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,users,error,saved:false});if(!/^[a-zA-Z0-9._-]{3,40}$/.test(username))return fail('Usernames must be 3–40 characters and use letters, numbers, dots, underscores or hyphens.');if(users.some(x=>x.username.toLowerCase()===username.toLowerCase()))return fail('That username is already in use.');if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return fail('Enter a valid email address or leave the field blank.');if(email&&users.some(x=>String(x.email||'').toLowerCase()===email))return fail('That email address is already in use.');if(password.length<12)return fail('Passwords must be at least 12 characters long.');users.push({id:crypto.randomUUID(),username,email,passwordHash:await hashAdminPassword(password),role,enabled:true,mustChangePassword:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),sessionVersion:1});writeAdminUsers(users);res.redirect(303,'/admin/users?saved=1')});
app.post('/admin/users/update',requireAdministrator,(req,res)=>{if(!validCsrf(req,res))return;const users=readAdminUsers(),u=users.find(x=>x.id===req.body.id);if(!u)return res.status(404).send('Account not found.');if(String(u.username||'').toLowerCase()==='webmaster')return res.status(403).send('The protected webmaster account cannot be changed here.');const role=req.body.role==='administrator'?'administrator':'editor',enabled=req.body.enabled==='on';if(u.id===req.adminSession.userId&&(!enabled||role!=='administrator'))return res.status(400).send('You cannot disable or demote your own administrator account.');if(u.role==='administrator'&&u.enabled&&(!enabled||role!=='administrator')&&users.filter(x=>x.role==='administrator'&&x.enabled).length<=1)return res.status(400).send('The last active administrator cannot be disabled or demoted.');u.role=role;u.enabled=enabled;u.sessionVersion=Number(u.sessionVersion||1)+1;u.updatedAt=new Date().toISOString();writeAdminUsers(users);res.redirect(303,'/admin/users?saved=1')});
app.post('/admin/users/password',requireAdministrator,async(req,res)=>{if(!validCsrf(req,res))return;const users=readAdminUsers(),u=users.find(x=>x.id===req.body.id),pw=typeof req.body.newPassword==='string'?req.body.newPassword:'';if(!u)return res.status(404).send('Account not found.');if(String(u.username||'').toLowerCase()==='webmaster')return res.status(403).send('The protected webmaster account password cannot be reset by another administrator.');if(pw.length<12)return res.status(400).send('Passwords must be at least 12 characters long.');u.passwordHash=await hashAdminPassword(pw);u.sessionVersion=Number(u.sessionVersion||1)+1;u.updatedAt=new Date().toISOString();writeAdminUsers(users);res.redirect(303,'/admin/users?saved=1')});
app.post('/admin/users/delete',requireAdministrator,(req,res)=>{if(!validCsrf(req,res))return;const users=readAdminUsers(),u=users.find(x=>x.id===req.body.id);if(!u)return res.status(404).send('Account not found.');if(String(u.username||'').toLowerCase()==='webmaster')return res.status(403).send('The protected webmaster account cannot be removed.');if(u.id===req.adminSession.userId)return res.status(400).send('You cannot remove your own account.');if(u.role==='administrator'&&u.enabled&&users.filter(x=>x.role==='administrator'&&x.enabled).length<=1)return res.status(400).send('The last active administrator cannot be removed.');writeAdminUsers(users.filter(x=>x.id!==u.id));res.redirect(303,'/admin/users?saved=1')});
app.get('/admin/email-settings',requireAdministrator,(req,res)=>{const settings=readAdminSettings().emailNotifications;res.render('admin/email-settings',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,settings,saved:req.query.saved==='1',error:'',guestbookInput:settings.guestbookAdditionalRecipients.join('\n'),contactInput:settings.contactRecipients.join('\n')})});
app.post('/admin/email-settings',requireAdministrator,(req,res)=>{
  if(!validCsrf(req,res))return;
  const old=readAdminSettings();
  const parseList=(value,label,required)=>{
    const raw=typeof value==='string'?value:'';
    const entries=[...new Set(raw.split(/[\r\n,;]+/).map(item=>cleanText(item,254).toLowerCase()).filter(Boolean))];
    if(entries.length>10)throw new Error(label+' can have no more than 10 email addresses.');
    if(entries.some(address=>!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)))throw new Error('Please check the email addresses in '+label+'.');
    if(required&&!entries.length)throw new Error('Add at least one email address for '+label+'.');
    return entries;
  };
  const guestbookInput=typeof req.body.guestbookAdditionalRecipients==='string'?req.body.guestbookAdditionalRecipients:'';
  const contactInput=typeof req.body.contactRecipients==='string'?req.body.contactRecipients:'';
  try{
    const guestbookAdditionalRecipients=parseList(guestbookInput,'Guest Book notifications',false).filter(address=>address!==CLUB_NOTIFICATION_EMAIL);
    const contactRecipients=parseList(contactInput,'Contact Form notifications',false).filter(address=>address!==CLUB_NOTIFICATION_EMAIL);
    writeAdminSettings({...old,emailNotifications:{guestbookAdditionalRecipients,contactRecipients}});
    return res.redirect(303,'/admin/email-settings?saved=1');
  }catch(error){
    return res.status(400).render('admin/email-settings',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,settings:old.emailNotifications,saved:false,error:error.message,guestbookInput,contactInput});
  }
});
app.get('/admin/settings',requireAdministrator,(req,res)=>res.render('admin/settings',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,settings:readAdminSettings(),saved:req.query.saved==='1'}));
app.post('/admin/settings',requireAdministrator,(req,res)=>{if(!validCsrf(req,res))return;const sessionMinutes=[30,45,60].includes(Number(req.body.sessionMinutes))?Number(req.body.sessionMinutes):45;writeAdminSettings({...readAdminSettings(),sessionMinutes});res.redirect(303,'/admin/settings?saved=1')});
app.get('/admin/maintenance/preview',requireAdministrator,(req,res)=>{res.set('X-Robots-Tag','noindex, nofollow').set('Cache-Control','no-store');res.render('maintenance',{maintenance:readAdminSettings().maintenance})});
app.get('/admin/maintenance',requireAdministrator,(req,res)=>{const settings=readAdminSettings().maintenance;res.render('admin/maintenance',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,maintenance:settings,status:maintenanceStatus(),startInput:formatNZDateTimeInput(settings.startAt),endInput:formatNZDateTimeInput(settings.endAt),saved:req.query.saved==='1',error:''})});
app.post('/admin/maintenance',requireAdministrator,(req,res)=>{if(!validCsrf(req,res))return;const old=readAdminSettings(),enabled=req.body.enabled==='on',title=cleanText(req.body.title,100)||'We’ll be back shortly',message=cleanMultilineText(req.body.message,1000)||'We’re carrying out scheduled maintenance to improve the Avon Toastmasters website. Please check back soon.',startValue=cleanText(req.body.startAt,16),endValue=cleanText(req.body.endAt,16);const parseLocal=value=>{if(!value)return '';if(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))throw new Error('Enter valid New Zealand date and time values.');const [date,time]=value.split('T');return eventLocalDateTimeToUtc(date,time).toISOString()};let startAt='',endAt='';try{startAt=parseLocal(startValue);endAt=parseLocal(endValue)}catch(error){return res.status(400).render('admin/maintenance',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,maintenance:{...old.maintenance,enabled,title,message},status:maintenanceStatus(),startInput:startValue,endInput:endValue,saved:false,error:error.message})}if(startAt&&endAt&&Date.parse(endAt)<=Date.parse(startAt))return res.status(400).render('admin/maintenance',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,maintenance:{...old.maintenance,enabled,title,message},status:maintenanceStatus(),startInput:startValue,endInput:endValue,saved:false,error:'The maintenance end time must be after the start time.'});writeAdminSettings({...old,maintenance:{enabled,title,message,startAt,endAt,updatedAt:new Date().toISOString(),updatedBy:req.adminSession.username}});res.redirect(303,'/admin/maintenance?saved=1')});
app.get('/admin/activity', requireAdmin, (req, res) => {
  res.json({ ok: true, expiresAt: req.adminSession.expiresAt });
});


/* Blog administration. All mutations require an authenticated admin session and CSRF. */
const adminNotificationsFile = path.join(__dirname, 'data', 'admin-notifications.json');
function readAdminNotifications() {
  try {
    const value = JSON.parse(fs.readFileSync(adminNotificationsFile, 'utf8'));
    if (value && typeof value === 'object' && value.users && typeof value.users === 'object') return value;
  } catch {}
  const value = { startedAt: new Date().toISOString(), users: {} };
  writeAdminNotifications(value);
  return value;
}
function writeAdminNotifications(value) {
  fs.mkdirSync(path.dirname(adminNotificationsFile), { recursive: true, mode: 0o750 });
  const temporary = adminNotificationsFile + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, adminNotificationsFile);
  try { fs.chmodSync(adminNotificationsFile, 0o600); } catch {}
}
function collectAdminNotifications(session, startedAt) {
  const items = [];
  const since = Date.parse(startedAt) || 0;
  if (session.role === 'administrator') {
    try {
      const guestbook = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'guestbook.json'), 'utf8'));
      if (Array.isArray(guestbook)) guestbook.forEach(entry => {
        const createdAt = entry.submittedAt || '';
        if (!entry.id || !createdAt || Date.parse(createdAt) < since) return;
        items.push({
          id: 'guestbook:' + entry.id,
          type: 'guestbook',
          title: 'New Guest Book entry',
          summary: [entry.firstName, entry.lastName].filter(Boolean).join(' ') || 'A visitor submitted the Guest Book',
          createdAt,
          href: '/admin/guestbook/' + encodeURIComponent(entry.id)
        });
      });
    } catch {}
  }
  const blog = readBlogData();
  blog.comments.filter(comment => comment.status === 'pending').forEach(comment => {
    const createdAt = comment.createdAt || '';
    if (!comment.id || !createdAt || Date.parse(createdAt) < since) return;
    const post = blog.posts.find(item => item.id === comment.postId);
    items.push({
      id: 'blog-comment:' + comment.id,
      type: 'blog-comment',
      title: 'New blog comment',
      summary: (comment.name || 'A visitor') + ' commented on “' + (post ? post.title : 'a blog article') + '”',
      createdAt,
      href: '/admin/blog#comments'
    });
  });
  return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 100);
}
function notificationUserState(store, userId) {
  if (!store.users[userId] || typeof store.users[userId] !== 'object') store.users[userId] = { read: [], cleared: [] };
  const state = store.users[userId];
  state.read = Array.isArray(state.read) ? state.read : [];
  state.cleared = Array.isArray(state.cleared) ? state.cleared : [];
  return state;
}
app.get('/admin/notifications', requireAdmin, (req, res) => {
  const store = readAdminNotifications();
  const state = notificationUserState(store, req.adminSession.userId);
  const all = collectAdminNotifications(req.adminSession, store.startedAt);
  const items = all.filter(item => !state.cleared.includes(item.id)).map(item => ({ ...item, read: state.read.includes(item.id) }));
  writeAdminNotifications(store);
  res.set('Cache-Control', 'no-store').json({ items, unread: items.filter(item => !item.read).length });
});
app.post('/admin/notifications', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const action = cleanText(req.body.action, 20);
  const store = readAdminNotifications();
  const state = notificationUserState(store, req.adminSession.userId);
  const current = collectAdminNotifications(req.adminSession, store.startedAt);
  if (action === 'read') {
    const id = cleanText(req.body.id, 180);
    if (!current.some(item => item.id === id)) return res.status(404).json({ error: 'Notification not found.' });
    if (!state.read.includes(id)) state.read.push(id);
  } else if (action === 'clear') {
    current.forEach(item => { if (!state.cleared.includes(item.id)) state.cleared.push(item.id); });
  } else {
    return res.status(400).json({ error: 'Invalid notification action.' });
  }
  state.read = state.read.slice(-1000);
  state.cleared = state.cleared.slice(-1000);
  writeAdminNotifications(store);
  res.set('Cache-Control', 'no-store').json({ ok: true });
});
app.get('/admin/blog', requireAdmin, (req,res) => {
  const data=readBlogData();
  res.render('admin/blog',{username:req.adminSession.username,role:req.adminSession.role,csrf:req.adminSession.csrf,posts:data.posts.sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))),comments:data.comments.sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))),editing:data.posts.find(p=>p.id===req.query.edit)||null,saved:req.query.saved==='1',error:'',reqQueryImported:req.query.imported!==undefined?Math.max(0,Number(req.query.imported)||0):null,reqQuerySkipped:Math.max(0,Number(req.query.skipped)||0),reqQueryDeleted:Math.max(0,Number(req.query.deleted)||0)});
});
const blogImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    const name = String(file.originalname || '').toLowerCase();
    if (name.endsWith('.json') || file.mimetype === 'application/json' || file.mimetype === 'text/json') return callback(null, true);
    callback(new Error('Upload a .json file.'));
  }
});
app.post('/admin/blog/import', requireAdmin, (req, res, next) => {
  blogImportUpload.single('blogFile')(req, res, error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).send(error.message || 'Unable to upload the JSON file.');
    next();
  });
}, (req, res) => {
  if (!validCsrf(req, res)) return;
  if (!req.file) return res.status(400).send('Choose a JSON file containing your blog articles.');
  let parsed;
  try { parsed = JSON.parse(req.file.buffer.toString('utf8')); }
  catch { return res.status(400).send('The file is not valid JSON. Check the file and try again.'); }
  const incoming = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.posts) ? parsed.posts : null;
  if (!incoming || !incoming.length || incoming.length > 50) {
    return res.status(400).send('The JSON file must contain between 1 and 50 articles in an array, or a { "posts": [...] } object.');
  }
  const data = readBlogData();
  const usedSlugs = new Set(data.posts.map(post => post.slug));
  const batchSlugs = new Set();
  const now = new Date().toISOString();
  const additions = [];
  let skipped = 0;
  for (let index = 0; index < incoming.length; index++) {
    const item = incoming[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return res.status(400).send('Article ' + (index + 1) + ' must be a JSON object.');
    const title = cleanText(item.title, 140);
    const slug = blogSlug(item.slug || title);
    const excerpt = cleanMultilineText(item.excerpt, 300);
    const body = sanitiseBlogHtml(item.body);
    const status = item.status === 'draft' ? 'draft' : 'scheduled';
    const publishAt = status === 'scheduled' ? nzLocalDateTimeToIso(item.publishAt) : '';
    if (title.length < 4 || slug.length < 3 || body.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').trim().length < 30) {
      return res.status(400).send('Article ' + (index + 1) + ' needs a title, valid slug and article body of at least 30 characters.');
    }
    if (status === 'scheduled' && (!publishAt || Date.parse(publishAt) <= Date.now())) {
      return res.status(400).send('Article ' + (index + 1) + ' needs a future publishAt date in New Zealand format: YYYY-MM-DDTHH:mm.');
    }
    if (usedSlugs.has(slug) || batchSlugs.has(slug)) { skipped++; continue; }
    batchSlugs.add(slug);
    const metaTitle = cleanText(item.metaTitle, 60);
    const metaDescription = cleanMultilineText(item.metaDescription, 160);
    const primaryKeyword = cleanText(item.primaryKeyword, 100);
    const secondaryKeywords = [...new Set((Array.isArray(item.secondaryKeywords) ? item.secondaryKeywords : String(item.secondaryKeywords || '').split(','))
      .map(value => cleanText(String(value), 80)).filter(Boolean))].slice(0, 10);
    additions.push({
      id: crypto.randomUUID(), title, slug, excerpt, body, metaTitle, metaDescription, primaryKeyword, secondaryKeywords,
      status, publishAt, createdAt: now, updatedAt: now, publishedAt: status === 'scheduled' ? publishAt : ''
    });
  }
  if (!additions.length) return res.redirect(303, '/admin/blog?imported=0&skipped=' + skipped);
  data.posts.unshift(...additions);
  writeBlogData(data);
  return res.redirect(303, '/admin/blog?imported=' + additions.length + '&skipped=' + skipped);
});

app.post('/admin/blog/save', requireAdmin, (req,res) => {
  if(!validCsrf(req,res)) return;
  const data=readBlogData(),id=cleanText(req.body.id,80)||crypto.randomUUID(),title=cleanText(req.body.title,140),slug=blogSlug(req.body.slug||title),excerpt=cleanMultilineText(req.body.excerpt,300),body=sanitiseBlogHtml(req.body.body);
  const metaTitle=cleanText(req.body.metaTitle,60);
  const metaDescription=cleanMultilineText(req.body.metaDescription,160);
  const primaryKeyword=cleanText(req.body.primaryKeyword,100);
  const secondaryKeywords=[...new Set(String(req.body.secondaryKeywords||'').split(',').map(value=>cleanText(value,80)).filter(Boolean))].slice(0,10);
  const requestedStatus=req.body.status==='published'?'published':req.body.status==='scheduled'?'scheduled':'draft';
  const publishAt=requestedStatus==='scheduled'?nzLocalDateTimeToIso(req.body.publishAt):'';
  if(title.length<4||slug.length<3||body.replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').trim().length<30) return res.status(400).send('Add a title, a valid URL slug, and an article of at least 30 characters.');
  if(requestedStatus==='scheduled'&&(!publishAt||Date.parse(publishAt)<=Date.now())) return res.status(400).send('Choose a valid future publication date and time in New Zealand time.');
  if(data.posts.some(p=>p.id!==id&&p.slug===slug)) return res.status(400).send('That blog URL is already in use.');
  const old=data.posts.find(p=>p.id===id),now=new Date().toISOString();
  const status=requestedStatus;
  const post={id,title,slug,excerpt,body,metaTitle,metaDescription,primaryKeyword,secondaryKeywords,status,publishAt,createdAt:old?.createdAt||now,updatedAt:now,publishedAt:status==='published'?(old?.publishedAt||now):status==='scheduled'?publishAt:''};
  const i=data.posts.findIndex(p=>p.id===id); if(i>=0)data.posts[i]=post;else data.posts.unshift(post);
  writeBlogData(data); res.redirect(303,'/admin/blog?saved=1');
});
app.post('/admin/blog/delete-selected', requireAdmin, (req,res) => {
  if(!validCsrf(req,res)) return;
  const submitted = Array.isArray(req.body.ids) ? req.body.ids : (req.body.ids ? [req.body.ids] : []);
  const ids = [...new Set(submitted.map(id => cleanText(id, 80)).filter(Boolean))];
  if (!ids.length || ids.length > 100) return res.status(400).send('Select between 1 and 100 articles to delete.');
  const data = readBlogData();
  const selected = new Set(ids);
  const before = data.posts.length;
  data.posts = data.posts.filter(post => !selected.has(post.id));
  const deleted = before - data.posts.length;
  if (!deleted) return res.status(404).send('None of the selected articles could be found.');
  data.comments = data.comments.filter(comment => !selected.has(comment.postId));
  writeBlogData(data);
  res.redirect(303, '/admin/blog?deleted=' + deleted);
});
app.post('/admin/blog/delete', requireAdmin, (req,res) => {
  if(!validCsrf(req,res)) return;
  const data=readBlogData(),id=cleanText(req.body.id,80);
  data.posts=data.posts.filter(p=>p.id!==id); data.comments=data.comments.filter(c=>c.postId!==id); writeBlogData(data);
  res.redirect(303,'/admin/blog?saved=1');
});
app.post('/admin/blog/comment', requireAdmin, (req,res) => {
  if(!validCsrf(req,res)) return;
  const data=readBlogData(),comment=data.comments.find(c=>c.id===req.body.id);
  if(!comment)return res.status(404).send('Comment not found.');
  if(req.body.action==='approve')comment.status='approved';else if(req.body.action==='reject')comment.status='rejected';else return res.status(400).send('Invalid moderation action.');
  comment.moderatedAt=new Date().toISOString();comment.moderatedBy=req.adminSession.username;writeBlogData(data);
  res.redirect(303,'/admin/blog?saved=1');
});

app.get('/admin/events', requireAdmin, (req, res) => {
  const events = readEvents().sort((a, b) => eventDateTime(a).localeCompare(eventDateTime(b)));
  res.render('admin/events', {
    username: req.adminSession.username,
    role: req.adminSession.role,
    csrf: req.adminSession.csrf,
    events,
    meetingExceptions: readAdminSettings().meetingSchedule.exceptions,
    scheduleSaved: req.query.scheduleSaved === '1',
    editing: events.find(item => String(item.id || '') === String(req.query.edit || '') || String(item.slug || '') === String(req.query.edit || '') || eventSlug(item) === String(req.query.edit || '')) || null,
    saved: req.query.saved === '1',
    error: ''
  });
});

app.post('/admin/meeting-schedule/save', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const submittedDates = Array.isArray(req.body.dates)
    ? req.body.dates
    : (req.body.dates ? [req.body.dates] : (req.body.date ? [req.body.date] : []));
  const dates = [...new Set(submittedDates.map(value => cleanText(value, 10)))];
  const message = cleanMultilineText(req.body.message, 240);
  const isValidDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    !Number.isNaN(Date.parse(date + 'T00:00:00Z')) &&
    new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
  if (!dates.length || dates.length > 100 || !dates.every(isValidDate) || !message) {
    return res.status(400).send('Select between 1 and 100 valid dates and enter a short message for visitors.');
  }
  const settings = readAdminSettings();
  const exceptionMap = new Map(settings.meetingSchedule.exceptions.map(item => [item.date, item]));
  for (const date of dates) exceptionMap.set(date, { date, message });
  const exceptions = [...exceptionMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  settings.meetingSchedule = { exceptions: exceptions.slice(0, 100) };
  writeAdminSettings(settings);
  res.redirect(303, '/admin/events?scheduleSaved=1');
});

app.post('/admin/meeting-schedule/delete', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const date = cleanText(req.body.date, 10);
  const settings = readAdminSettings();
  settings.meetingSchedule.exceptions = settings.meetingSchedule.exceptions.filter(item => item.date !== date);
  writeAdminSettings(settings);
  res.redirect(303, '/admin/events?scheduleSaved=1');
});

app.get('/api/meeting-schedule', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
  res.json({ exceptions: readAdminSettings().meetingSchedule.exceptions });
});

app.post('/admin/events/save', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const items = readEvents();
  const id = cleanText(req.body.id, 80) || crypto.randomUUID();
  const title = cleanText(req.body.title, 120);
  const requestedSlug = cleanText(req.body.slug, 80);
  const slug = slugifyEvent(requestedSlug || title);
  const description = cleanMultilineText(req.body.description, 2000);
  const category = ['competition', 'open-house', 'workshop', 'social', 'special', 'other'].includes(req.body.category) ? req.body.category : 'other';
  const date = cleanText(req.body.date, 10);
  const startTime = cleanText(req.body.startTime, 5);
  const endTime = cleanText(req.body.endTime, 5);
  const location = cleanText(req.body.location, 180);
  const bookingLink = safeAnnouncementLink(req.body.bookingLink);
  const eventLinks = [];
  const rawEventLinks = cleanMultilineText(req.body.eventLinks, 5000);
  for (const line of rawEventLinks.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
    const separator = line.indexOf('|');
    if (separator < 1) return res.status(400).send('Enter each event link as Label | https://example.com.');
    const label = cleanText(line.slice(0, separator), 80);
    const url = safeAnnouncementLink(line.slice(separator + 1).trim());
    if (!label || !url) return res.status(400).send('Each event link needs a label and a valid secure https:// URL or local page path.');
    eventLinks.push({ label, url });
    if (eventLinks.length > 8) return res.status(400).send('You can add up to 8 additional event links.');
  }
  const imageUrl = safeAnnouncementImage(req.body.imageUrl);
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const validDate = value => datePattern.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
  if (!title || title.length < 3 || !description || description.length < 10) return res.status(400).send('Please enter an event title and a description of at least 10 characters.');
  if (!slug || slug.length < 3 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(400).send('Please enter a valid event URL using letters, numbers and hyphens.');
  if (items.some(entry => entry.id !== id && eventSlug(entry) === slug)) return res.status(400).send('That event URL is already in use. Please choose a different custom URL.');
  if (!validDate(date) || !timePattern.test(startTime) || (endTime && !timePattern.test(endTime))) return res.status(400).send('Please enter a valid New Zealand event date and time.');
  if (endTime && endTime <= startTime) return res.status(400).send('The event end time must be later than its start time.');
  if (!location) return res.status(400).send('Please enter an event location.');
  if (bookingLink === null) return res.status(400).send('Use a local page path or a secure https:// booking link.');
  if (eventLinks.some(link => link.url === bookingLink)) return res.status(400).send('The booking link is already included in the additional event links.');
  const item = { id, slug, enabled: req.body.enabled === 'on', title, description, category, date, startTime, endTime, location, bookingLink, eventLinks, imageUrl, updatedAt: new Date().toISOString() };
  const index = items.findIndex(entry => entry.id === id);
  if (index >= 0) items[index] = item; else items.unshift(item);
  writeEvents(items);
  res.redirect(303, '/admin/events?saved=1');
});

app.post('/admin/events/toggle', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const items = readEvents();
  const item = items.find(entry => entry.id === req.body.id);
  if (!item) return res.status(404).send('Event not found.');
  item.enabled = req.body.enabled === 'on';
  item.updatedAt = new Date().toISOString();
  writeEvents(items);
  res.redirect(303, '/admin/events?saved=1');
});

app.post('/admin/events/delete', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  writeEvents(readEvents().filter(item => item.id !== req.body.id));
  res.redirect(303, '/admin/events?saved=1');
});


app.get('/admin/first-login',(req,res)=>{
  const session=req.adminSession;
  if(!session)return res.redirect(303,'/admin');
  const user=readAdminUsers().find(x=>x.id===session.userId);
  if(!user||!user.mustChangePassword)return res.redirect(303,'/admin');
  res.render('admin/first-login',{username:user.username,csrf:session.csrf,error:''});
});

app.post('/admin/first-login',async(req,res)=>{
  const session=req.adminSession;
  if(!session)return res.redirect(303,'/admin');
  if(!validCsrf(req,res))return;

  const users=readAdminUsers();
  const user=users.find(x=>x.id===session.userId);
  const email=cleanText(req.body.email,254).toLowerCase();
  const password=typeof req.body.newPassword==='string'?req.body.newPassword:'';
  const confirm=typeof req.body.confirmPassword==='string'?req.body.confirmPassword:'';

  const fail=error=>res.status(400).render('admin/first-login',{
    username:session.username,csrf:session.csrf,error
  });

  if(!user||!user.mustChangePassword)return res.redirect(303,'/admin');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return fail('Enter a valid email address.');
  if(users.some(x=>x.id!==user.id&&String(x.email||'').toLowerCase()===email))
    return fail('That email address is already in use.');
  if(password.length<12)return fail('Your new password must be at least 12 characters long.');
  if(password!==confirm)return fail('The passwords do not match.');

  user.email=email;
  user.passwordHash=await hashAdminPassword(password);
  user.mustChangePassword=false;
  user.sessionVersion=Number(user.sessionVersion||1)+1;
  user.updatedAt=new Date().toISOString();

  writeAdminUsers(users);
  clearAdminCookie(res);
  clearPendingCookie(res,session);
  res.redirect(303,'/admin');
});

app.post('/admin/login', async (req, res) => {
  if (!adminReady()) {
    return res.status(503).send('Admin accounts are not configured. Check the initial administrator environment settings.');
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const next = safeAdminReturnPath(req.body.next);
  const render = (status,error) => res.status(status).render('admin/login',{
    error,next,turnstileSiteKey:process.env.TURNSTILE_SITE_KEY||''
  });

  if (!limitAdminLogin(ip)) {
    return render(429,'Too many sign-in attempts. Please wait 15 minutes and try again.');
  }

  if (!await verifyAdminTurnstile(cleanText(req.body['cf-turnstile-response'],4096),ip)) {
    return render(400,'Please complete the security check and try again.');
  }

  const username = cleanText(req.body.username,254);
  const password = typeof req.body.password==='string'?req.body.password:'';

  const user = readAdminUsers().find(x =>
    x.enabled &&
    (
      x.username.toLowerCase()===username.toLowerCase() ||
      (x.email&&x.email.toLowerCase()===username.toLowerCase())
    )
  );

  let ok = false;
  try {
    ok = Boolean(user&&await verifyPasswordHash(password,user.passwordHash));
  } catch(error) {
    console.error('Admin password verification failed:',error.message);
  }

  if (!user||!ok) return render(401,'The username or password was incorrect.');

  adminAttempts.delete(ip);

  const authStage = user.mustChangePassword
    ? 'first_login'
    : user.twoFactorSecret ? 'two_factor' : 'setup';

  const csrf = crypto.randomBytes(24).toString('hex');

  clearAdminCookie(res);
  clearPendingCookie(res,getPendingAdminSession(req));
  setPendingCookie(res,{
    userId:user.id,
    username:user.username,
    role:user.role,
    sessionVersion:Number(user.sessionVersion||1),
    csrf,
    authStage,
    next
  });

  if (authStage==='first_login') return res.redirect(303,'/admin/first-login');
  if (authStage==='two_factor') return res.redirect(303,'/admin/2fa/verify');

  res.redirect(303,'/admin/2fa/setup');
});;



const mediaUploadDir = path.join(__dirname, 'public', 'uploads', 'media');
async function getProcessableImageBuffer(file) {
  const extension = path.extname(file.originalname || '').toLowerCase();
  const mimeType = (file.mimetype || '').toLowerCase();
  const isHeic = ['.heic', '.heif'].includes(extension) || ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(mimeType);
  if (!isHeic) return file.buffer;
  // Decode HEIC first because Sharp's standard prebuilt binaries do not decode HEVC.
  return Buffer.from(await heicConvert({ buffer: file.buffer, format: 'JPEG', quality: 0.92 }));
}
function listMediaFiles() {
  try {
    return fs.readdirSync(mediaUploadDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.webp$/.test(entry.name))
      .map(entry => {
        const filename = entry.name;
        const fullPath = path.join(mediaUploadDir, filename);
        const stat = fs.statSync(fullPath);
        return { filename, url: '/uploads/media/' + filename, bytes: stat.size, modified: stat.mtime.toISOString() };
      }).sort((a,b) => b.modified.localeCompare(a.modified));
  } catch { return []; }
}
app.get('/admin/media', requireAdmin, (req, res) => {
  res.render('admin/media', {
    username: req.adminSession.username,
    role: req.adminSession.role,
    csrf: req.adminSession.csrf,
    files: listMediaFiles(),
    uploaded: req.query.uploaded === '1',
    error: ''
  });
});
app.post('/admin/blog/image-upload', requireAdmin, (req, res, next) => {
  announcementUpload.single('editorImage')(req, res, error => {
    if (error) {
      if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Image is too large. Maximum size is 8 MB.' });
      return res.status(400).json({ error: 'Please choose a valid image file.' });
    }
    next();
  });
}, async (req, res) => {
  if (!validCsrf(req, res)) return res.status(403).json({ error: 'Your session has expired. Refresh the page and try again.' });
  if (!req.file) return res.status(400).json({ error: 'Choose an image to upload.' });
  try {
    const imageBuffer = await getProcessableImageBuffer(req.file);
    const metadata = await sharp(imageBuffer, { limitInputPixels: 40000000 }).metadata();
    if (!['jpeg', 'png', 'webp', 'avif'].includes(metadata.format)) return res.status(400).json({ error: 'Use JPEG, PNG, WebP, AVIF or HEIC.' });
    const filename = crypto.randomUUID() + '.webp';
    fs.mkdirSync(mediaUploadDir, { recursive: true, mode: 0o750 });
    await sharp(imageBuffer, { limitInputPixels: 40000000 }).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80, effort: 4 }).toFile(path.join(mediaUploadDir, filename));
    return res.json({ url: '/uploads/media/' + filename });
  } catch (error) {
    console.error('Blog editor image processing failed:', error.message);
    return res.status(400).json({ error: 'That image could not be processed. Please try another image.' });
  }
});
app.post('/admin/media/upload', requireAdmin, (req, res, next) => {
  announcementUpload.single('mediaImage')(req, res, error => {
    if (error) {
      if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).send('Image is too large. Please choose an image under 8 MB.');
      return res.status(400).send('Please choose one valid image file.');
    }
    next();
  });
}, async (req, res) => {
  if (!validCsrf(req, res)) return;
  if (!req.file) return res.status(400).send('Please choose an image to upload.');
  try {
    const imageBuffer = await getProcessableImageBuffer(req.file);
    const metadata = await sharp(imageBuffer, { limitInputPixels: 40000000 }).metadata();
    if (!['jpeg', 'png', 'webp', 'avif'].includes(metadata.format)) {
      return res.status(400).send('Please upload a JPEG, PNG, WebP, AVIF or HEIC image.');
    }
    const filename = crypto.randomUUID() + '.webp';
    fs.mkdirSync(mediaUploadDir, { recursive: true, mode: 0o750 });
    await sharp(imageBuffer, { limitInputPixels: 40000000 })
      .rotate()
      .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80, effort: 4 })
      .toFile(path.join(mediaUploadDir, filename));
    return res.redirect(303, '/admin/media?uploaded=1');
  } catch (error) {
    console.error('Media image processing failed:', error.message);
    return res.status(400).send('That image could not be processed. Please try a JPEG, PNG, WebP, AVIF or HEIC image.');
  }
});
app.post('/admin/media/delete', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const filename = cleanText(req.body.filename, 60);
  if (!/^[a-f0-9-]{36}\.webp$/.test(filename)) return res.status(400).send('Invalid image filename.');
  const filePath = path.join(mediaUploadDir, filename);
  try { fs.unlinkSync(filePath); } catch (error) {
    if (error.code === 'ENOENT') return res.status(404).send('Image not found.');
    throw error;
  }
  res.redirect(303, '/admin/media');
});

app.post('/admin/upload-image', requireAdmin, (req, res, next) => {
  announcementUpload.single('announcementImage')(req, res, error => {
    if (error) {
      if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).send('Image is too large. Please choose an image under 8 MB.');
      return res.status(400).send('Please choose one valid image file.');
    }
    next();
  });
}, async (req, res) => {
  if (!validCsrf(req, res)) return;
  if (!req.file) return res.status(400).send('Please choose an image to upload.');
  try {
    const imageBuffer = await getProcessableImageBuffer(req.file);
    const metadata = await sharp(imageBuffer, { limitInputPixels: 40000000 }).metadata();
    if (!['jpeg', 'png', 'webp', 'avif'].includes(metadata.format)) {
      return res.status(400).send('Please upload a JPEG, PNG, WebP, AVIF or HEIC image.');
    }
    const filename = crypto.randomUUID() + '.webp';
    fs.mkdirSync(mediaUploadDir, { recursive: true, mode: 0o750 });
    await sharp(imageBuffer, { limitInputPixels: 40000000 })
      .rotate()
      .resize({ width: 1600, height: 1000, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78, effort: 4 })
      .toFile(path.join(mediaUploadDir, filename));
    const imageUrl = '/uploads/media/' + filename;
    return res.redirect(303, '/admin/announcements?image=' + encodeURIComponent(imageUrl));
  } catch (error) {
    console.error('Announcement image processing failed:', error.message);
    return res.status(400).send('That image could not be processed. Please try a JPEG, PNG, WebP, AVIF or HEIC image.');
  }
});
app.post('/admin/save', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const items = readAnnouncements();
  const id = cleanText(req.body.id, 80) || crypto.randomUUID();
  const title = cleanText(req.body.title, 100);
  const message = cleanText(req.body.message, 500);
  const buttonText = cleanText(req.body.buttonText, 40);
  const buttonLink = safeAnnouncementLink(req.body.buttonLink);
  const imageUrl = safeAnnouncementImage(req.body.imageUrl);
  const type = ['general', 'important', 'event', 'urgent'].includes(req.body.type) ? req.body.type : 'general';
  const nowNZ = nzDateTime();
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const validDate = value => datePattern.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
  const suppliedStartDate = cleanText(req.body.startDate, 10);
  const suppliedStartTime = cleanText(req.body.startTime, 5);
  if ((suppliedStartDate && !validDate(suppliedStartDate)) || (suppliedStartTime && !timePattern.test(suppliedStartTime))) {
    return res.status(400).send('Please enter a valid New Zealand start date and time.');
  }
  const startDate = validDate(suppliedStartDate) ? suppliedStartDate : nowNZ.slice(0, 10);
  const startTime = timePattern.test(suppliedStartTime) ? suppliedStartTime : (startDate === nowNZ.slice(0, 10) ? nowNZ.slice(11, 16) : '00:00');
  const suppliedEndDate = cleanText(req.body.endDate, 10);
  const suppliedEndTime = cleanText(req.body.endTime, 5);
  if ((suppliedEndDate && !validDate(suppliedEndDate)) || (suppliedEndTime && !timePattern.test(suppliedEndTime))) {
    return res.status(400).send('Please enter a valid New Zealand end date and time.');
  }
  const endDate = validDate(suppliedEndDate) ? suppliedEndDate : (timePattern.test(suppliedEndTime) ? startDate : '');
  const endTime = endDate ? (timePattern.test(suppliedEndTime) ? suppliedEndTime : '23:59') : '';
  if (!title || !message) return res.status(400).send('Please enter both an announcement heading and message.');
  if (buttonLink === null) return res.status(400).send('Use a local page path or a secure https:// button link.');
  if (!validDate(startDate) || !timePattern.test(startTime) || (endDate && (!validDate(endDate) || !timePattern.test(endTime)))) {
    return res.status(400).send('Please enter valid New Zealand start and end dates and times.');
  }
  if (endDate && endDate + 'T' + endTime < startDate + 'T' + startTime) {
    return res.status(400).send('The end date and time must be after the start date and time.');
  }
  const enabled = req.body.enabled === 'on';
  const item = { id, enabled, type, title, message, imageUrl, buttonText: buttonLink ? buttonText : '', buttonLink, startDate, startTime, endDate, endTime, updatedAt: new Date().toISOString() };
  const index = items.findIndex(entry => entry.id === id);
  if (enabled) {
    const conflict = findAnnouncementConflict(items, item);
    if (conflict) return res.status(409).render('admin/dashboard', {
      username: req.adminSession.username, role: req.adminSession.role, csrf: req.adminSession.csrf, announcements: items,
      editing: item, saved: false, nowNZ: nzDateTime(),
      error: 'Schedule conflict: "' + cleanText(conflict.title, 100) + '" is already scheduled during this time. Change the start or end date/time before saving.'
    });
  }
  if (index >= 0) items[index] = item; else items.unshift(item);
  writeAnnouncements(items);
  res.redirect(303, '/admin/announcements?saved=1');
});
app.post('/admin/toggle', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  const items = readAnnouncements();
  const item = items.find(entry => entry.id === req.body.id);
  if (!item) return res.status(404).send('Announcement not found.');
  const shouldEnable = req.body.enabled === 'on';
  if (shouldEnable) {
    const conflict = findAnnouncementConflict(items, item);
    if (conflict) return res.status(409).render('admin/dashboard', {
      username: req.adminSession.username, csrf: req.adminSession.csrf, announcements: items,
      editing: item, saved: false, nowNZ: nzDateTime(),
      error: 'Schedule conflict: "' + cleanText(conflict.title, 100) + '" is already scheduled during this time. Edit the schedule before publishing.'
    });
  }
  item.enabled = shouldEnable;
  writeAnnouncements(items);
  res.redirect(303, '/admin/announcements?saved=1');
});
app.post('/admin/delete', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  writeAnnouncements(readAnnouncements().filter(entry => entry.id !== req.body.id));
  res.redirect(303, '/admin/announcements?saved=1');
});
app.post('/admin/logout', requireAdmin, (req, res) => {
  if (!validCsrf(req, res)) return;
  clearAdminCookie(res);
  clearPendingCookie(res,req.adminSession);
  res.redirect(303, '/admin');
});

// Keep legacy .html addresses working while making clean URLs canonical.
const legacyPageRedirects = {
  '/about-us/': '/about',
  '/contact-us/': '/visit',
  '/the-programme/': '/experience',
  '/about.html': '/about',
  '/benefits.html': '/benefits',
  '/experience.html': '/experience',
  '/faq.html': '/faq',
  '/join.html': '/join',
  '/meetings.html': '/meetings',
  '/visit.html': '/visit',
  '/events.html': '/events',
  '/public-speaking-christchurch.html': '/public-speaking-christchurch'
};
for (const [legacyUrl, cleanUrl] of Object.entries(legacyPageRedirects)) {
  app.get(legacyUrl, (req, res) => res.redirect(301, cleanUrl));
}

app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  dotfiles: 'deny'
}));

// Make the current announcement and maintenance state available to every server-rendered page.
app.use((req, res, next) => {
  res.locals.announcement = getPublicAnnouncement();
  res.locals.maintenanceMode = isMaintenanceActive();
  next();
});

// Public maintenance gate. Static assets and admin routes remain available; authenticated
// administrators can browse the real site while everyone else receives HTTP 503.
app.use((req,res,next)=>{
  if(!isMaintenanceActive())return next();
  if(req.path==='/health'||req.path==='/healthz'||req.path==='/admin'||req.path.startsWith('/admin/'))return next();
  const session=getAdminSession(req);
  const eligibleAdmin=session&&session.authStage==='verified'&&
    readAdminUsers().find(user=>
      user.id===session.userId &&
      user.enabled &&
      user.role==='administrator' &&
      !user.mustChangePassword
    );
  if(eligibleAdmin){res.locals.maintenancePreview=true;return next();}
  const maintenance=readAdminSettings().maintenance;
  res.set('Retry-After','3600').set('X-Robots-Tag','noindex, nofollow').set('Cache-Control','no-store');
  if(req.path.startsWith('/api/'))return res.status(503).json({success:false,message:'The website is temporarily unavailable for maintenance.'});
  if(req.method!=='GET'&&req.method!=='HEAD')return res.status(503).type('text/plain').send('The website is temporarily unavailable for maintenance.');
  return res.status(503).render('maintenance',{maintenance});
});

app.get('/index.html', (req, res) => res.redirect(301, '/'));

// Short, memorable link for visitors to leave an Avon Toastmasters Google review.
app.get('/review', (req, res) => res.redirect(302, 'https://search.google.com/local/writereview?placeid=ChIJm5X6pmiLMW0R_nscPejQJ5Q'));

app.get('/events', (req, res, next) => {
  const events = getPublicEvents();
  res.render('layout', {
    pageName: 'events',
    currentPage: 'events',
    announcement: getPublicAnnouncement(),
    events
  }, (err, html) => {
    if (err) return next(err);
    res.type('html').send(html);
  });
});


function eventLocalDateTimeToUtc(dateValue, timeValue) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateValue || '')) ||
      !/^\d{2}:\d{2}$/.test(String(timeValue || ''))) {
    throw new Error('Invalid event date or time');
  }

  const [year, month, day] = dateValue.split('-').map(Number);
  const [hour, minute] = timeValue.split(':').map(Number);

  if (month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59) {
    throw new Error('Invalid event date or time');
  }

  const target = Date.UTC(year, month - 1, day, hour, minute);
  const formatter = new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  let result = target;

  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(result))
        .filter(part => part.type !== 'literal')
        .map(part => [part.type, Number(part.value)])
    );

    const representedAsUtc = Date.UTC(
      parts.year, parts.month - 1, parts.day,
      parts.hour, parts.minute, parts.second
    );

    result = target - (representedAsUtc - result);
  }

  return new Date(result);
}

function getEventCalendarTimes(event) {
  const start = eventLocalDateTimeToUtc(event.date, event.startTime || '19:00');
  const end = event.endTime
    ? eventLocalDateTimeToUtc(event.date, event.endTime)
    : new Date(start.getTime() + 90 * 60 * 1000);

  if (end <= start) throw new Error('Event end time must be after its start time');

  return { start, end };
}

function calendarUtcDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function escapeCalendarText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function makeGoogleCalendarUrl(event) {
  const { start, end } = getEventCalendarTimes(event);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: event.title,
    dates: calendarUtcDate(start) + '/' + calendarUtcDate(end),
    details: String(event.description || '') + '\n\nEvent information: ' + eventUrl(event),
    location: event.location || 'St Albans Community Centre, Christchurch',
    ctz: 'Pacific/Auckland'
  });

  return 'https://calendar.google.com/calendar/render?' + params.toString();
}

function makeEventIcs(event) {
  const { start, end } = getEventCalendarTimes(event);
  const uid = (event.id || eventSlug(event)) + '@toastmasters.net.nz';
  const description = String(event.description || '') +
    '\n\nEvent information: ' + eventUrl(event);

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Avon Toastmasters//Event Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + escapeCalendarText(uid),
    'DTSTAMP:' + calendarUtcDate(new Date()),
    'DTSTART:' + calendarUtcDate(start),
    'DTEND:' + calendarUtcDate(end),
    'SUMMARY:' + escapeCalendarText(event.title),
    'DESCRIPTION:' + escapeCalendarText(description),
    'LOCATION:' + escapeCalendarText(event.location || ''),
    'URL:' + eventUrl(event),
    'END:VEVENT',
    'END:VCALENDAR'
  ];

  return lines.join('\r\n') + '\r\n';
}

app.get('/events/:slug/calendar.ics', (req, res) => {
  const requestedSlug = String(req.params.slug || '');
  const event = getPublicEvents().find(item =>
    eventSlug(item) === requestedSlug
  );

  if (!event) {
    return res.status(404).send('This event could not be found.');
  }

  try {
    const filename = eventSlug(event) + '.ics';
    const calendar = makeEventIcs(event);

    res.set({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + filename + '"',
      'Cache-Control': 'no-store'
    });

    return res.send(calendar);
  } catch (error) {
    console.error('Unable to generate event calendar file:', error);
    return res.status(400).send('This event does not have valid calendar date and time details.');
  }
});

app.get('/events/:slug', (req, res, next) => {
  const requestedSlug = String(req.params.slug || '');

  const event = getPublicEvents().find(item =>
    eventSlug(item) === requestedSlug
  );

  if (!event) {
    return res.status(404).send('This event could not be found. It may have been unpublished or removed.');
  }

  const categoryLabels = {
    competition: 'Speech competition',
    'open-house': 'Open house',
    workshop: 'Workshop',
    social: 'Club social',
    special: 'Special event',
    other: 'Club event'
  };

  const eventUrlValue = eventUrl(event);
  const descriptionParagraphs = String(event.description || '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.trim())
    .filter(Boolean);

  res.render('layout', {
    pageName: 'event',
    currentPage: 'events',
    announcement: getPublicAnnouncement(),
    event,
    eventUrl: eventUrlValue,
    googleCalendarUrl: makeGoogleCalendarUrl(event),
    calendarDownloadUrl: '/events/' + encodeURIComponent(eventSlug(event)) + '/calendar.ics',
    categoryLabel: categoryLabels[event.category] || 'Club event',
    eventStartIso: nzLocalDateTimeToIso(event.date + 'T' + (event.startTime || '00:00')),
    eventEndIso: event.endTime ? nzLocalDateTimeToIso(event.date + 'T' + event.endTime) : '',
    descriptionParagraphs
  }, (err, html) => {
    if (err) return next(err);
    res.type('html').send(html);
  });
});

const pages = {
  '/': 'index',
  '/about': 'about',
  '/benefits': 'benefits',
  '/experience': 'experience',
  '/faq': 'faq',
  '/join': 'join',
  '/meetings': 'meetings',
  '/visit': 'visit',
  '/free-visit': 'free-visit',
  '/public-speaking-christchurch': 'public-speaking-christchurch'
};

for (const [url, pageName] of Object.entries(pages)) {
  app.get(url, (req, res, next) => {
    res.render('layout', {
      pageName,
      currentPage: pageName,
      announcement: getPublicAnnouncement()
    }, (err, html) => {
      if (err) return next(err);
      res.type('html').send(html);
    });
  });
}

require('./guestbook')(app, { requireAdministrator, validCsrf, cleanText, verifyTurnstile, nodemailer, readAdminSettings });

app.use((req, res) => {
  res.status(404).send('Page not found');
});

app.use((err, req, res, next) => {
  console.error(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Your message is too large.' });
  }
  res.status(500).send('An internal server error occurred.');
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Avon Toastmasters server running on http://127.0.0.1:${PORT}`);
});
