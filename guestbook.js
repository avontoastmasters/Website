const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function registerGuestbook(app, deps) {
  const { requireAdministrator, validCsrf, cleanText, verifyTurnstile, nodemailer } = deps;
  const file = path.join(__dirname, 'data', 'guestbook.json');
  const attempts = new Map();
  const rateWindow = 15 * 60 * 1000;
  function read() {
    try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; }
    catch { return []; }
  }
  function write(rows) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  function noCache(res) {
    res.set({ 'Cache-Control': 'no-store, no-cache, must-revalidate, private', Pragma: 'no-cache', 'X-Robots-Tag': 'noindex, nofollow' });
  }
  function nzDate(value) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
  }
  function csvCell(value) { let text = String(value == null ? '' : value); if (/^[=+@\\-\\t\\r]/.test(text)) text = "'" + text; return '"' + text.replace(/"/g, '""') + '"'; }

  app.get('/guestbook', (req, res) => {
    noCache(res);
    res.render('guestbook', { siteKey: process.env.TURNSTILE_SITE_KEY || '0x4AAAAAAGOdEcQMTT3VMD9-', today: nzDate(new Date()), success: req.query.sent === '1', error: '' });
  });

  app.post('/guestbook', async (req, res) => {
    noCache(res);
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let state = attempts.get(ip);
    if (!state || now - state.started >= rateWindow) state = { started: now, count: 0 };
    state.count++;
    attempts.set(ip, state);
    const fail = (message, status = 400) => res.status(status).render('guestbook', {
      siteKey: process.env.TURNSTILE_SITE_KEY || '', today: nzDate(new Date()), success: false, error: message
    });
    if (state.count > 5) return fail('Too many attempts. Please wait a little before trying again.', 429);
    if (cleanText(req.body.website, 120)) return res.redirect(303, '/guestbook?sent=1');
    const firstName = cleanText(req.body.firstName, 60);
    const lastName = cleanText(req.body.lastName, 60);
    const email = cleanText(req.body.email, 254).toLowerCase();
    const phone = cleanText(req.body.phone, 40);
    const meetingDate = cleanText(req.body.meetingDate, 10);
    const suburb = cleanText(req.body.suburb, 100);
    const firstVisit = cleanText(req.body.firstVisit, 10);
    const heardAbout = cleanText(req.body.heardAbout, 100);
    const interests = Array.isArray(req.body.interests) ? req.body.interests.map(v => cleanText(v, 80)).filter(Boolean).slice(0, 8) : [cleanText(req.body.interests, 80)].filter(Boolean);
    const joining = cleanText(req.body.joining, 10);
    const comments = cleanText(req.body.comments, 1000);
    if (!firstName || !lastName || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (!/^\d{4}-\d{2}-\d{2}$/.test(meetingDate) || Number.isNaN(Date.parse(meetingDate + 'T00:00:00Z')) || new Date(meetingDate + 'T00:00:00Z').toISOString().slice(0,10) !== meetingDate) || !['yes','no'].includes(firstVisit) || !['yes','no','maybe'].includes(joining) || req.body.privacyConsent !== 'on') {
      return fail('Please complete the required fields and agree to the privacy notice.');
    }
    if (!await verifyTurnstile(req.body['cf-turnstile-response'], ip, 'guestbook')) return fail('Please complete the security check and try again.', 400);
    const entry = { id: crypto.randomUUID(), firstName, lastName, email, phone, meetingDate, suburb, firstVisit, heardAbout, interests, joining, comments, privacyConsent: true, submittedAt: new Date().toISOString() };
    const rows = read();
    rows.unshift(entry);
    write(rows);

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
          connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
        });
        await transporter.sendMail({
          from: { name: 'Avon Toastmasters Guest Book', address: process.env.GUESTBOOK_FROM || 'guestbook@toastmasters.net.nz' },
          to: 'hello@toastmasters.net.nz',
          replyTo: { name: firstName + ' ' + lastName, address: email },
          subject: 'New Avon Toastmasters guest book entry',
          text: [
            'A visitor has signed the Avon Toastmasters guest book.',
            '', 'Name: ' + firstName + ' ' + lastName, 'Email: ' + email,
            'Phone: ' + (phone || 'Not provided'), 'Meeting date: ' + meetingDate,
            'First visit: ' + firstVisit, 'Suburb: ' + (suburb || 'Not provided'),
            'Heard about us: ' + (heardAbout || 'Not provided'),
            'Interests: ' + (interests.join(', ') || 'Not provided'),
            'Interested in joining: ' + joining, 'Comments: ' + (comments || 'None'),
            '', 'Submitted: ' + entry.submittedAt
          ].join('\n')
        });
      } catch (error) {
        console.error('Guest book notification email failed:', error.message);
      } finally {
        if (transporter) transporter.close();
      }
    } else {
      console.error('Guest book saved, but SMTP_USER or SMTP_PASS is not configured; notification email not sent.');
    }
    attempts.delete(ip);
    res.redirect(303, '/guestbook?sent=1');
  });

  app.get('/admin/guestbook/qr.png', requireAdministrator, async (req, res) => {
    noCache(res);
    try {
      const QRCode = require('qrcode');
      const png = await QRCode.toBuffer('https://toastmasters.net.nz/guestbook', { type: 'png', errorCorrectionLevel: 'H', margin: 2, width: 720, color: { dark: '#004165', light: '#FFFFFF' } });
      res.type('png').send(png);
    } catch (error) {
      console.error('Guest book QR generation failed:', error.message);
      res.status(500).type('text/plain').send('Unable to generate the guest book QR code.');
    }
  });

  app.get('/admin/guestbook', requireAdministrator, (req, res) => {
    noCache(res);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : '';
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : '';
    const q = cleanText(req.query.q, 120).toLowerCase();
    const all = read().sort((a,b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
    const rows = all.filter(x => {
      const date = nzDate(new Date(x.submittedAt));
      const matchesDate = (!from || date >= from) && (!to || date <= to);
      const matchesText = !q || [x.firstName,x.lastName,x.email,x.phone,x.suburb].some(v => String(v || '').toLowerCase().includes(q));
      return matchesDate && matchesText;
    });
    res.render('admin/guestbook', { username: req.adminSession.username, role: req.adminSession.role, csrf: req.adminSession.csrf, rows, total: all.length, from, to, q });
  });

  app.get('/admin/guestbook/export.csv', requireAdministrator, (req, res) => {
    noCache(res);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : '';
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : '';
    const rows = read().filter(x => {
      const date = nzDate(new Date(x.submittedAt));
      return (!from || date >= from) && (!to || date <= to);
    });
    const columns = ['submittedAt','meetingDate','firstName','lastName','email','phone','suburb','firstVisit','heardAbout','interests','joining','comments'];
    const lines = [columns.join(','), ...rows.map(x => columns.map(k => csvCell(Array.isArray(x[k]) ? x[k].join('; ') : x[k])).join(','))];
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="avon-guestbook-' + (from || 'all') + '-to-' + (to || 'all') + '.csv"' });
    res.send('\uFEFF' + lines.join('\r\n'));
  });

  app.post('/admin/guestbook/delete', requireAdministrator, (req, res) => {
    noCache(res);
    if (!validCsrf(req, res)) return;
    const id = cleanText(req.body.id, 80);
    write(read().filter(x => x.id !== id));
    res.redirect(303, '/admin/guestbook');
  });
};
