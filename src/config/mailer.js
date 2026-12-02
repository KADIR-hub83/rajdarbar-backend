const nodemailer = require("nodemailer");

const smtpUrl = process.env.SMTP_URL;
const mailFrom = process.env.MAIL_FROM;

if (!smtpUrl || !mailFrom) {
  console.error("SMTP configuration is missing");
}

const transporter = smtpUrl
  ? nodemailer.createTransport(smtpUrl)
  : null;

async function sendEmail({ to, subject, html }) {
  if (!transporter || !mailFrom) {
    throw new Error("Email delivery is not configured");
  }

  return transporter.sendMail({
    from: mailFrom,
    to,
    subject,
    html,
  });
}

module.exports = { sendEmail };