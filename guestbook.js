const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function registerGuestbook(app, deps) {
  const { requireAdministrator, validCsrf, cleanText, verifyTurnstile, nodemailer, readAdminSettings } = deps;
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
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(value).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  }
  function nzDisplayDate(value) {
    return new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: '2-digit', year: 'numeric' }).format(value);
  }
  function nzDateTime(value) {
    const date = new Date(value);
    return { date: nzDisplayDate(date), time: nzTime(date) };
  }
  function nzTime(value) {
    return new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit', hour12: true }).format(value).replace(/\s/g, '').toLowerCase();
  }
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }
  function displayMeetingDate(value) {
    const [year, month, day] = String(value).split('-').map(Number);
    return new Intl.DateTimeFormat('en-NZ', {
      timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric'
    }).format(new Date(Date.UTC(year, month - 1, day, 12)));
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
    if (phone && !/^[0-9]+$/.test(phone)) {
      return fail('Please enter numbers only in the phone number field. Do not use letters, spaces or symbols.');
    }
    const suburb = cleanText(req.body.suburb, 100);
    const firstVisit = cleanText(req.body.firstVisit, 10);
    const heardAbout = cleanText(req.body.heardAbout, 100);
    const interests = Array.isArray(req.body.interests) ? req.body.interests.map(v => cleanText(v, 80)).filter(Boolean).slice(0, 8) : [cleanText(req.body.interests, 80)].filter(Boolean);
    const joining = cleanText(req.body.joining, 10);
    const comments = cleanText(req.body.comments, 1000);
    if (!firstName || !lastName || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !['yes','no'].includes(firstVisit) || !['yes','no','maybe'].includes(joining) || req.body.privacyConsent !== 'on') {
      return fail('Please complete the required fields and agree to the privacy notice.');
    }
    if (!await verifyTurnstile(req.body['cf-turnstile-response'], ip, 'guestbook')) return fail('Please complete the security check and try again.', 400);
    const submittedAt = new Date().toISOString();
    // The visit/meeting date is recorded from the actual submission time in New Zealand,
    // rather than trusting a browser-provided date field that can be affected by timezone offsets.
    const meetingDate = nzDate(new Date(submittedAt));
    const entry = { id: crypto.randomUUID(), firstName, lastName, email, phone, meetingDate, suburb, firstVisit, heardAbout, interests, joining, comments, privacyConsent: true, submittedAt };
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
        const submitted = new Date(entry.submittedAt);
        const meetingDateNZ = displayMeetingDate(meetingDate);
        const submittedDateNZ = nzDisplayDate(submitted);
        const submittedTimeNZ = nzTime(submitted);
        const fields = [
          ['Name', firstName + ' ' + lastName],
          ['Email', email],
          ['Phone', phone],
          ['Meeting date', meetingDateNZ],
          ['First visit', firstVisit === 'yes' ? 'Yes' : 'No'],
          ['Suburb / area', suburb || 'Not provided'],
          ['Heard about us', heardAbout || 'Not provided'],
          ['Interests', interests.join(', ') || 'Not provided'],
          ['Interested in joining', joining === 'yes' ? 'Yes' : joining === 'maybe' ? 'Would like to learn more' : 'No'],
          ['Comments', comments || 'None']
        ];
        const htmlRows = fields.map(([label, value]) =>
          '<tr><th align="left" style="padding:11px 14px;border-bottom:1px solid #e6ecef;background:#f5f8f9;color:#526671;font-size:13px;width:36%;vertical-align:top;">' +
          escapeHtml(label) + '</th><td style="padding:11px 14px;border-bottom:1px solid #e6ecef;color:#152a36;font-size:14px;vertical-align:top;">' +
          escapeHtml(value) + '</td></tr>'
        ).join('');
        await transporter.sendMail({
          from: { name: 'Avon Toastmasters Guest Book', address: process.env.GUESTBOOK_FROM || 'guestbook@toastmasters.net.nz' },
          to: [...new Set(['hello@toastmasters.net.nz', ...readAdminSettings().emailNotifications.guestbookAdditionalRecipients])],
          replyTo: { name: firstName + ' ' + lastName, address: email },
          subject: 'New guest book entry – ' + firstName + ' ' + lastName,
          text: [
            'NEW AVON TOASTMASTERS GUEST BOOK ENTRY',
            '',
            ...fields.map(([label, value]) => label + ': ' + value),
            '',
            'Submitted: ' + submittedDateNZ + ' at ' + submittedTimeNZ + ' (New Zealand time)'
          ].join('\n'),
          html: '<div style="margin:0;padding:28px 12px;background:#f3f6f7;font-family:Arial,sans-serif;color:#152a36;">' +
            '<div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #dce4e7;border-radius:12px;overflow:hidden;">' +
            '<div style="padding:24px 26px;background:#004165;color:#ffffff;"><div style="font-size:12px;font-weight:bold;letter-spacing:2px;">AVON TOASTMASTERS</div>' +
            '<h1 style="margin:12px 0 4px;font-size:22px;line-height:1.3;">New guest book entry</h1>' +
            '<p style="margin:0;color:#e5eef2;font-size:14px;">A visitor has signed the guest book.</p></div>' +
            '<div style="padding:22px 26px;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">' +
            htmlRows + '</table><p style="margin:20px 0 0;padding-top:14px;border-top:1px solid #e6ecef;color:#647780;font-size:12px;">' +
            '<strong>Submitted:</strong> ' + escapeHtml(submittedDateNZ) + ' at ' + escapeHtml(submittedTimeNZ) +
            ' (New Zealand time)</p></div></div></div>'
        });;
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

  app.get('/admin/guestbook/:id', requireAdministrator, (req, res) => {
    noCache(res);
    const entry = read().find(x => x.id === req.params.id);
    if (!entry) return res.status(404).type('text/plain').send('Guest book entry not found.');
    const submitted = nzDateTime(entry.submittedAt);
    const meetingDateFormatted = entry.submittedAt ? nzDisplayDate(new Date(entry.submittedAt)) : (entry.meetingDate ? displayMeetingDate(entry.meetingDate) : '');
    const details = [
      { label: 'First name', value: entry.firstName },
      { label: 'Last name', value: entry.lastName },
      { label: 'Email address', value: entry.email, type: 'email' },
      { label: 'Phone number', value: entry.phone, type: 'phone' },
      { label: 'Meeting date', value: meetingDateFormatted },
      { label: 'First visit', value: entry.firstVisit ? (entry.firstVisit === 'yes' ? 'Yes' : 'No') : '' },
      { label: 'Suburb / area', value: entry.suburb },
      { label: 'How they heard about us', value: entry.heardAbout },
      { label: 'Interests', value: Array.isArray(entry.interests) ? entry.interests.join(', ') : entry.interests },
      { label: 'Interested in joining', value: entry.joining ? (entry.joining === 'yes' ? 'Yes' : entry.joining === 'maybe' ? 'Would like to learn more' : 'No') : '' },
      { label: 'Comments', value: entry.comments },
      { label: 'Privacy consent', value: entry.privacyConsent ? 'Agreed' : '' }
    ].map(item => ({ ...item, value: item.value == null || String(item.value).trim() === '' ? 'Not provided' : item.value, missing: item.value == null || String(item.value).trim() === '' }));
    res.render('admin/guestbook-entry', {
      username: req.adminSession.username, role: req.adminSession.role, csrf: req.adminSession.csrf,
      entry, details, submittedDate: submitted.date, submittedTime: submitted.time
    });
  });

  app.post('/admin/guestbook/delete', requireAdministrator, (req, res) => {
    noCache(res);
    if (!validCsrf(req, res)) return;
    const id = cleanText(req.body.id, 80);
    write(read().filter(x => x.id !== id));
    res.redirect(303, '/admin/guestbook');
  });
};
