'use strict';
// The emails Chicken Remote sends: verification, sign-in and password-reset
// codes, plus a test message. Plain text and a simple HTML version with
// inline styles (what email apps support).

const { CODE_TTL_MS } = require('./account');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function layout({ preheader, heading, lead, code, note }) {
  const font = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const codeBlock = code ? `
          <tr><td style="padding:8px 32px 4px">
            <div style="font:700 40px/1 'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;letter-spacing:12px;color:#ffb13b;background:#151a26;border:1px solid #ff8a1f;border-radius:14px;padding:22px 0 22px 12px;text-align:center">${escapeHtml(code)}</div>
          </td></tr>
          <tr><td style="padding:10px 32px 0;font:13px/1.5 ${font};color:#8d96ab;text-align:center">Expires in ${Math.round(CODE_TTL_MS / 60000)} minutes. Use it once.</td></tr>` : '';
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:#07080d">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#07080d;padding:32px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#0e111a;border:1px solid #232a3b;border-radius:20px">
        <tr><td style="padding:28px 32px 6px;font:800 18px/1 ${font};color:#f3f5fb">&#x1F414; Chicken <span style="color:#ff8a1f">Remote</span></td></tr>
        <tr><td style="padding:18px 32px 6px;font:800 24px/1.25 ${font};color:#f3f5fb">${escapeHtml(heading)}</td></tr>
        <tr><td style="padding:4px 32px 18px;font:15px/1.6 ${font};color:#b6bdcd">${lead}</td></tr>${codeBlock}
        <tr><td style="padding:22px 32px 30px;font:13px/1.6 ${font};color:#8d96ab">${note}</td></tr>
      </table>
      <div style="padding:16px;font:12px/1.5 ${font};color:#5d6579">Sent by Chicken Remote on your own laptop.</div>
    </td></tr>
  </table>
</body></html>`;
}

function codeEmail({ purpose, code, computerName = 'your laptop', deviceName = 'a device', ip = '' }) {
  const pc = `"${computerName}"`;
  const variants = {
    verify: {
      subject: `${code} is your Chicken Remote verification code`,
      heading: 'Verify your email',
      lead: `Enter this code in the Chicken Remote host panel on ${pc} to finish creating your account.`,
      note: "Didn't create an account? You can ignore this email.",
    },
    'sign-in': {
      subject: `${code} is your Chicken Remote sign-in code`,
      heading: 'Sign-in code',
      lead: `"${deviceName}"${ip ? ` (${ip})` : ''} is signing in to ${pc}. Enter this code on that device. You will still approve the connection on the laptop.`,
      note: "Not you? Don't share this code. Deny the request on your laptop and change your password in the host panel.",
    },
    reset: {
      subject: `${code} is your Chicken Remote password reset code`,
      heading: 'Reset your password',
      lead: `Enter this code in the host panel on ${pc} to choose a new password.`,
      note: "Didn't ask to reset your password? You can ignore this email; your password stays the same.",
    },
  };
  const v = variants[purpose];
  if (!v) throw new Error(`unknown email purpose: ${purpose}`);
  const plainLead = v.lead;
  const text = [
    v.heading,
    '',
    plainLead,
    '',
    `    ${code}`,
    '',
    `The code expires in ${Math.round(CODE_TTL_MS / 60000)} minutes and works once.`,
    '',
    v.note,
    '',
    '-- Chicken Remote',
  ].join('\n');
  const esc = (s) => escapeHtml(s);
  const htmlLead = purpose === 'sign-in'
    ? `<b style="color:#f3f5fb">${esc(deviceName)}</b>${ip ? ` (${esc(ip)})` : ''} is signing in to ${esc(pc)}. Enter this code on that device. You will still approve the connection on the laptop.`
    : esc(v.lead);
  const html = layout({ preheader: `${code} · ${plainLead}`, heading: v.heading, lead: htmlLead, code, note: esc(v.note) });
  return { subject: v.subject, text, html };
}

function testEmail({ computerName = 'your laptop' }) {
  const lead = `Chicken Remote on "${computerName}" can send you codes. Sign-in codes will arrive here.`;
  return {
    subject: 'Chicken Remote can send you codes',
    text: `Email works!\n\n${lead}\n\n-- Chicken Remote`,
    html: layout({ preheader: lead, heading: 'Email works!', lead: escapeHtml(lead), code: '', note: 'You can delete this message.' }),
  };
}

module.exports = { codeEmail, testEmail, escapeHtml };
