const express = require('express');
const session = require('express-session');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const { Pool } = require('pg');
const { Resend } = require('resend');
const Stripe = require('stripe');
const Anthropic = require('@anthropic-ai/sdk');
const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
const { createChatEngine } = require('./chat-engine');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'alpaca123';
const resend = new Resend(process.env.RESEND_API_KEY);
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'dru9wjewk',
  api_key: process.env.CLOUDINARY_API_KEY || '162939922515555',
  api_secret: process.env.CLOUDINARY_API_SECRET || 'SNX1JYnIoZKE5KxmI_6Fhh3pZTw'
});

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: { folder: 'sanctuary', allowed_formats: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }
});
const upload = multer({ storage });

app.set('view engine', 'ejs');
app.use(express.static('public'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'sanctuary-secret-key-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

// Cart middleware
app.use((req, res, next) => {
  if (!req.session.cart) req.session.cart = [];
  res.locals.cartCount = req.session.cart.reduce((sum, item) => sum + item.quantity, 0);
  res.locals.STRIPE_PUBLISHABLE_KEY = STRIPE_PUBLISHABLE_KEY;
  next();
});

// SEO: canonical URL for every page, and noindex on pages that should not appear in search
const SITE_URL = (process.env.SITE_URL || 'https://www.sierraalpacas.org').replace(/\/+$/, '');
app.use((req, res, next) => {
  res.locals.siteUrl = SITE_URL;
  res.locals.canonicalPath = req.path;
  res.locals.canonicalUrl = SITE_URL + req.path;
  res.locals.noindex = /^\/(cart|order|chat|admin)(\/|$)/.test(req.path);
  next();
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send([
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /cart',
    'Disallow: /order/',
    'Disallow: /chat/',
    '',
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    ''
  ].join('\n'));
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    const animals = (await pool.query('SELECT id FROM animals')).rows;
    const products = (await pool.query('SELECT id FROM products WHERE active = true')).rows;
    const paths = ['/', '/animals', '/about', '/book', '/donate', '/shop']
      .concat(animals.map(a => '/animal/' + encodeURIComponent(a.id)))
      .concat(products.map(p => '/shop/' + encodeURIComponent(p.id)));
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + paths.map(p => `  <url><loc>${SITE_URL}${p}</loc></url>`).join('\n')
      + '\n</urlset>\n';
    res.type('application/xml').send(xml);
  } catch (e) {
    res.status(500).type('text/plain').send('Sitemap unavailable');
  }
});

// Plain-text summary for AI assistants and answer engines (llms.txt convention)
app.get('/llms.txt', async (req, res) => {
  try {
    const row = (await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0];
    const s = formatSettings(row);
    const animals = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const lines = [
      `# ${s.siteName}`,
      '',
      `> ${String(s.about || s.tagline || '').replace(/\s+/g, ' ').trim()}`,
      '',
      s.location ? `Location: ${s.location}` : '',
      s.email ? `Email: ${s.email}` : '',
      s.phone ? `Phone: ${s.phone}` : '',
      '',
      '## Pages',
      `- [Meet the herd](${SITE_URL}/animals): every animal at the sanctuary, with photos and stories`,
      `- [Book a visit](${SITE_URL}/book): schedule a visit to meet the animals`,
      `- [Support us](${SITE_URL}/donate): donations and memberships`,
      `- [Shop](${SITE_URL}/shop): merchandise that supports the sanctuary`,
      `- [About](${SITE_URL}/about): who we are`,
      '',
      '## Animals',
      ...animals.map(a => `- [${a.name}](${SITE_URL}/animal/${encodeURIComponent(a.id)}): ${[a.breed, a.species].filter(Boolean).join(' ')}${a.personality ? '. ' + a.personality : ''}`),
      ''
    ].filter((l, i, arr) => l !== '' || arr[i - 1] !== '');
    res.type('text/plain').send(lines.join('\n'));
  } catch (e) {
    res.status(500).type('text/plain').send('Unavailable');
  }
});

function requireAdmin(req, res, next) {
  if (req.session.isAdmin) return next();
  res.redirect('/admin/login');
}

// Escape visitor-typed text before putting it into email HTML
function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function safeBooking(b) {
  const out = {};
  for (const k of Object.keys(b)) out[k] = escapeHtml(b[k]);
  return out;
}

// ---------- Spam protection (no extra packages) ----------
const crypto = require('crypto');
const FORM_SECRET = process.env.SESSION_SECRET || 'sanctuary-secret-key-change-me';

// Signed timestamp put in every form. Bots that post directly don't have one,
// and bots that fill the form instantly fail the minimum-time check.
function makeFormToken() {
  const t = Date.now().toString(36);
  const sig = crypto.createHmac('sha256', FORM_SECRET).update(t).digest('hex').slice(0, 20);
  return t + '.' + sig;
}
function checkFormToken(token, minMs = 3000) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return 'no-token';
  const [t, sig] = token.split('.');
  const good = crypto.createHmac('sha256', FORM_SECRET).update(t).digest('hex').slice(0, 20);
  if (sig !== good) return 'bad-token';
  const age = Date.now() - parseInt(t, 36);
  if (!(age >= 0)) return 'bad-token';
  if (age < minMs) return 'too-fast';
  if (age > 2 * 24 * 60 * 60 * 1000) return 'expired';
  return null;
}

function clientIp(req) {
  return (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';
}
const rateBuckets = new Map();
function rateLimited(kind, req, max, windowMs) {
  const key = kind + ':' + clientIp(req);
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  hits.push(now);
  rateBuckets.set(key, hits);
  return hits.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, hits] of rateBuckets) if (!hits.some(ts => now - ts < 60 * 60 * 1000)) rateBuckets.delete(k);
}, 10 * 60 * 1000).unref();

const countLinks = (str) => (String(str || '').match(/https?:\/\/|www\.|\[url|<a\s/gi) || []).length;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function logSpam(where, reason, req) { console.log(`Blocked spam on ${where}: ${reason} (${clientIp(req)})`); }

// Make a fresh form token available to every page (footer signup, booking form)
app.use((req, res, next) => { res.locals.formToken = makeFormToken(); next(); });

// Unread booking count for the admin nav badge
app.use('/admin', async (req, res, next) => {
  res.locals.newBookingCount = 0;
  if (req.session.isAdmin) {
    try {
      const r = await pool.query('SELECT COUNT(*) FROM bookings WHERE read_at IS NULL');
      res.locals.newBookingCount = parseInt(r.rows[0].count, 10) || 0;
    } catch (e) {}
  }
  next();
});

async function sendWelcomeEmail(email) {
  try {
    await resend.emails.send({
      from: 'Sierra Alpaca Sanctuary <hello@sierraalpacas.org>',
      to: email,
      subject: 'Welcome to Sierra Alpaca Sanctuary! 🦙',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="margin: 0; padding: 0; background-color: #f5f5f4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f4; padding: 40px 20px;">
            <tr>
              <td align="center">
                <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                  <tr>
                    <td style="background: linear-gradient(135deg, #059669 0%, #047857 100%); padding: 40px; text-align: center;">
                      <p style="font-size: 48px; margin: 0;">🦙</p>
                      <h1 style="color: #ffffff; font-size: 28px; font-weight: 600; margin: 16px 0 0 0;">Welcome to the Herd!</h1>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding: 40px;">
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 20px 0;">Thank you for joining the Sierra Alpaca Sanctuary community.</p>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 20px 0;">You'll receive updates about our animals, upcoming events, and ways to support our mission of providing forever homes for alpaca and other animals in the Sierra Nevada foothills.</p>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 20px 0;">In the meantime:</p>
                      <table width="100%" cellpadding="0" cellspacing="0" style="margin: 24px 0;">
                        <tr><td align="center" style="padding: 8px;"><a href="https://www.sierraalpacas.org/animals" style="display: inline-block; background-color: #059669; color: #ffffff; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 500; font-size: 14px;">Meet Our Animals</a></td></tr>
                        <tr><td align="center" style="padding: 8px;"><a href="https://www.sierraalpacas.org/book" style="display: inline-block; background-color: #f3f4f6; color: #374151; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 500; font-size: 14px;">Book a Visit</a></td></tr>
                        <tr><td align="center" style="padding: 8px;"><a href="https://www.sierraalpacas.org/donate" style="display: inline-block; background-color: #f3f4f6; color: #374151; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 500; font-size: 14px;">Become a Member</a></td></tr>
                      </table>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 24px 0 0 0;">With warm regards,<br><strong>Sierra Alpaca Sanctuary</strong></p>
                    </td>
                  </tr>
                  <tr>
                    <td style="background-color: #f9fafb; padding: 24px 40px; border-top: 1px solid #e5e7eb;">
                      <p style="color: #9ca3af; font-size: 12px; margin: 0; text-align: center;">Sierra Alpaca Sanctuary · Camino, California</p>
                      <p style="color: #9ca3af; font-size: 12px; margin: 8px 0 0 0; text-align: center;">You're receiving this because you signed up at sierraalpacas.org</p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `
    });
  } catch (e) {
    console.error('Welcome email failed:', e);
  }
}

async function sendBookingConfirmation(booking) {
  booking = safeBooking(booking);
  try {
    await resend.emails.send({
      from: 'Sierra Alpaca Sanctuary <hello@sierraalpacas.org>',
      to: booking.email,
      subject: 'We received your visit request! 🦙',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body style="margin: 0; padding: 0; background-color: #f5f5f4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f4; padding: 40px 20px;">
            <tr>
              <td align="center">
                <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                  <tr>
                    <td style="background: linear-gradient(135deg, #059669 0%, #047857 100%); padding: 40px; text-align: center;">
                      <p style="font-size: 48px; margin: 0;">🦙</p>
                      <h1 style="color: #ffffff; font-size: 28px; font-weight: 600; margin: 16px 0 0 0;">Thank You, ${booking.contact}!</h1>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding: 40px;">
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 24px 0;">We've received your request for a <strong>${booking.type}</strong> visit.</p>
                      <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; margin: 0 0 24px 0;">
                        <tr>
                          <td style="padding: 24px;">
                            <p style="color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 4px 0;">Organization</p>
                            <p style="color: #111827; font-size: 16px; font-weight: 500; margin: 0 0 16px 0;">${booking.organization}</p>
                            <p style="color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 4px 0;">Preferred Date</p>
                            <p style="color: #111827; font-size: 16px; font-weight: 500; margin: 0 0 16px 0;">${booking.date || 'Flexible'}</p>
                            <p style="color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 4px 0;">Expected Attendees</p>
                            <p style="color: #111827; font-size: 16px; font-weight: 500; margin: 0;">${booking.attendees || 'TBD'}</p>
                          </td>
                        </tr>
                      </table>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 24px 0;">We'll review your request and get back to you within 24-48 hours.</p>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0;">With warm regards,<br><strong>Sierra Alpaca Sanctuary</strong></p>
                    </td>
                  </tr>
                  <tr><td style="background-color: #f9fafb; padding: 24px 40px; border-top: 1px solid #e5e7eb;"><p style="color: #9ca3af; font-size: 12px; margin: 0; text-align: center;">Sierra Alpaca Sanctuary · Camino, California</p></td></tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `
    });
  } catch (e) {
    console.error('Booking confirmation failed:', e);
  }
}

async function sendBookingNotification(booking) {
  const raw = booking;
  booking = safeBooking(booking);
  try {
    await resend.emails.send({
      from: 'Sierra Alpaca Sanctuary <hello@sierraalpacas.org>',
      to: 'noah@sierraalpacas.org',
      reply_to: raw.email,
      subject: `New visit request: ${raw.organization} (${raw.type})`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px;">
          <h2 style="color: #059669;">New Booking Request</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Type:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.type}</td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Organization:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.organization}</td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Contact:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.contact}</td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Email:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><a href="mailto:${booking.email}">${booking.email}</a></td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Phone:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.phone || 'Not provided'}</td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Date:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.date || 'Flexible'}</td></tr>
            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;"><strong>Attendees:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e5e7eb;">${booking.attendees || 'TBD'}</td></tr>
            <tr><td style="padding: 8px 0;"><strong>Message:</strong></td><td style="padding: 8px 0;">${booking.message || 'None'}</td></tr>
          </table>
          <p style="margin-top: 24px;"><a href="https://www.sierraalpacas.org/admin/bookings/${booking.id}" style="background-color: #059669; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px;">View in Admin</a></p>
        </div>
      `
    });
  } catch (e) {
    console.error('Booking notification failed:', e);
  }
}

async function sendOrderConfirmation(order, items) {
  try {
    const itemsHtml = items.map(item => `
      <tr>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${item.name}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb; text-align: center;">${item.quantity}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb; text-align: right;">$${(item.price * item.quantity / 100).toFixed(2)}</td>
      </tr>
    `).join('');
    
    await resend.emails.send({
      from: 'Sierra Alpaca Sanctuary <hello@sierraalpacas.org>',
      to: order.email,
      subject: 'Your order is confirmed! 🦙',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body style="margin: 0; padding: 0; background-color: #f5f5f4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f4; padding: 40px 20px;">
            <tr>
              <td align="center">
                <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                  <tr>
                    <td style="background: linear-gradient(135deg, #059669 0%, #047857 100%); padding: 40px; text-align: center;">
                      <p style="font-size: 48px; margin: 0;">🦙</p>
                      <h1 style="color: #ffffff; font-size: 28px; font-weight: 600; margin: 16px 0 0 0;">Order Confirmed!</h1>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding: 40px;">
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 24px 0;">Thank you for your order, ${order.name}! Your purchase supports the animals at Sierra Alpaca Sanctuary.</p>
                      <p style="color: #6b7280; font-size: 14px; margin: 0 0 16px 0;">Order #${order.id.slice(0, 8).toUpperCase()}</p>
                      <table width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 24px 0;">
                        <tr style="background-color: #f9fafb;">
                          <th style="padding: 12px; text-align: left; font-size: 14px;">Item</th>
                          <th style="padding: 12px; text-align: center; font-size: 14px;">Qty</th>
                          <th style="padding: 12px; text-align: right; font-size: 14px;">Price</th>
                        </tr>
                        ${itemsHtml}
                        <tr>
                          <td colspan="2" style="padding: 12px; text-align: right; font-weight: 600;">Total:</td>
                          <td style="padding: 12px; text-align: right; font-weight: 600;">$${(order.total / 100).toFixed(2)}</td>
                        </tr>
                      </table>
                      <div style="background-color: #f9fafb; border-radius: 12px; padding: 20px; margin: 0 0 24px 0;">
                        <p style="color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 4px 0;">Shipping To</p>
                        <p style="color: #111827; font-size: 14px; margin: 0;">${order.name}<br>${order.address}<br>${order.city}, ${order.state} ${order.zip}</p>
                      </div>
                      <p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0;">We'll send you tracking info when your order ships!</p>
                    </td>
                  </tr>
                  <tr><td style="background-color: #f9fafb; padding: 24px 40px; border-top: 1px solid #e5e7eb;"><p style="color: #9ca3af; font-size: 12px; margin: 0; text-align: center;">Sierra Alpaca Sanctuary · Camino, California</p></td></tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `
    });
  } catch (e) {
    console.error('Order confirmation failed:', e);
  }
}

async function sendOrderNotification(order, items) {
  try {
    const itemsList = items.map(item => `${item.name} x${item.quantity}`).join(', ');
    await resend.emails.send({
      from: 'Sierra Alpaca Sanctuary <hello@sierraalpacas.org>',
      to: 'noah@sierraalpacas.org',
      subject: `New Order: $${(order.total / 100).toFixed(2)}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px;">
          <h2 style="color: #059669;">New Order Received!</h2>
          <p><strong>Order:</strong> #${order.id.slice(0, 8).toUpperCase()}</p>
          <p><strong>Items:</strong> ${itemsList}</p>
          <p><strong>Total:</strong> $${(order.total / 100).toFixed(2)}</p>
          <p><strong>Customer:</strong> ${order.name} (${order.email})</p>
          <p><strong>Ship To:</strong><br>${order.address}<br>${order.city}, ${order.state} ${order.zip}</p>
          <p style="margin-top: 24px;"><a href="https://www.sierraalpacas.org/admin/orders" style="background-color: #059669; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px;">View Orders</a></p>
        </div>
      `
    });
  } catch (e) {
    console.error('Order notification failed:', e);
  }
}const speciesKnowledge = {
  Alpaca: {
    origin: "Alpacas were domesticated in the Andes mountains of South America over 6,000 years ago, descended from wild vicuñas. We were bred for our fiber, not meat or labor.",
    sounds: "We alpacas communicate through humming! A soft hum means I'm content or curious. A sharp, high-pitched alarm call warns the herd of danger. Snorts or clucks mean I'm annoyed.",
    diet: "I eat grass hay like orchard grass or timothy, fresh pasture, and camelid-specific minerals. I'm a very efficient digester - I don't need much food!",
    treats: "I can have small pieces of carrot, apple slices without seeds, pumpkin, or banana peels as rare treats. But only a little!",
    toxic: "I can't eat grain-heavy feeds, sweet feed, bread, avocado, onions, garlic, or food meant for dogs, horses, or chickens. These can make me very sick or worse.",
    health: "I need annual shearing in spring, toenail trimming every 2-3 months, vaccinations, and regular checkups. I hide illness well, so my humans watch me carefully.",
    fiber: "My fleece is amazing! It's semi-hollow, so it traps air and keeps me warm. It's softer than sheep wool, hypoallergenic, and water-resistant. No lanolin either!",
    lifespan: "Alpacas live 15-25 years with good care. Seniors like me become calmer and help stabilize the herd.",
    behavior: "We're curious but cautious. We prefer calm, predictable environments. We watch each other constantly - if one alpaca notices danger, we all react.",
    poop: "Here's something cool - we use communal poop piles! The whole herd agrees on bathroom spots. It reduces parasites and keeps our pasture clean. Our manure is great for gardens too!",
    feet: "We have soft, padded feet, not hooves. This means we're gentle on the land - less soil compaction and erosion than other livestock.",
    heat: "I'm adapted to high altitudes, so heat is my enemy. I need shade, airflow, and fresh water. Open-mouth breathing means I'm in trouble.",
    social: "We're highly social and need other alpacas. A lonely alpaca is a stressed alpaca. We have complex herd dynamics and remember both kind and unkind treatment.",
    defense: "We're not fighters. We watch, we alarm call, and we stand together. Coyotes don't like our unpredictability. We notice things before sheep do.",
    shearing: "Shearing happens once a year in spring. It feels SO good to lose that heavy fleece! In Andean cultures, shearing was ceremonial and respected."
  },
  Sheep: {
    origin: "Sheep were among the first animals humans domesticated, about 10,000 years ago in Mesopotamia. We've been companions to humans longer than almost any other animal.",
    sounds: "We communicate through bleating! Different bleats mean hunger, stress, or separation. Bonded sheep also make soft murmurs to each other.",
    diet: "I eat grass pasture and hay. I'm a true ruminant with four stomach compartments, which makes me incredibly efficient at converting grass to energy.",
    treats: "I can have small amounts of apple, carrot, or leafy greens as treats. But my main diet should be forage.",
    toxic: "Copper is very dangerous for sheep - even small amounts can kill us over time. I also can't have avocado, onions, or moldy food.",
    health: "I need regular hoof trimming, parasite management, and watching for flystrike. Most sheep health problems come from management, not disease.",
    fiber: "My wool is wonderful! Different breeds have different wool - some fine, some long, some more like hair. It keeps me warm in winter and cool in summer.",
    lifespan: "Sheep typically live 10-12 years, but in sanctuary settings with good care, we can reach our mid-teens.",
    behavior: "I think in 'us,' not 'me.' My survival strategy is staying with my flock. Panic spreads fast, but so does calm. One anxious sheep can upset everyone.",
    poop: "Unlike alpacas, I poop randomly around the pasture. This means more parasite risk and my manure needs composting before garden use.",
    vision: "I have nearly 300-degree vision! I'm great at detecting motion but poor at depth perception. Shadows and sudden contrasts startle me.",
    social: "I have strong leader-follower dynamics. I need my flock - isolation is deeply stressful for me. I'm an emotional amplifier.",
    stress: "I don't 'look sick' until I'm very sick. Warning signs: lagging behind, head down, ears drooped, isolation, or grinding teeth.",
    calm: "Calm environments matter more for sheep than almost any livestock. Predictability is everything to me."
  }
};

const breedKnowledge = {
  'Huacaya': {
    description: "I'm a Huacaya alpaca - we have fluffy, crimped fiber that makes us look like teddy bears! About 90% of alpacas are Huacaya.",
    personality: "Huacayas are known for being curious but cautious. We're generally calmer than Suri alpacas.",
    fiber: "My fleece is dense and crimped, standing perpendicular to my body. It's what gives me that fluffy teddy-bear look!",
    origin: "Huacayas were developed in the high Andes for cold, harsh climates. Our dense fleece protected us at elevations of 11,000-16,000 feet."
  },
  'Suri': {
    description: "I'm a Suri alpaca - we're rare, only about 10% of alpacas! Our fiber hangs in long, silky locks like dreadlocks.",
    personality: "Suris tend to be a bit more alert and spirited than Huacayas. We're known for being elegant.",
    fiber: "My fleece is long, silky, and hangs in pencil-like locks. It's prized for luxury textiles.",
    origin: "Suris are rarer and were often kept by Incan royalty. Our fiber was considered sacred."
  },
  'Valais Blacknose': {
    description: "I'm a Valais Blacknose sheep from the Swiss Alps! We're famous for our black faces, ears, and knees against fluffy white wool.",
    personality: "We're known for being unusually calm and people-friendly for sheep. We're confident, curious, and often become 'ambassador sheep' because we're so approachable.",
    fiber: "I have dense, long wool that protected my ancestors in the cold Alps. But it means I need careful shearing and I'm sensitive to heat.",
    origin: "I come from the Valais region of Switzerland, bred for high elevation and rugged terrain. I look like a toy, but I come from cliffs!",
    care: "My heavy wool means strict shearing schedules and watching for flystrike. I do best in cool, dry climates.",
    emotional: "We Valais struggle when removed from social settings. Once we bond with our herd or humans, we're deeply loyal."
  },
  'Dorper': {
    description: "I'm a Dorper sheep, originally from South Africa! We're a cross between Dorset Horn and Blackhead Persian sheep.",
    personality: "We're confident and food-motivated. Some might say we assume resources belong to us! We need clear boundaries.",
    fiber: "I have a hair and wool mix, so I don't need as much shearing as wool sheep. I shed naturally.",
    origin: "Dorpers were developed in South Africa to thrive in harsh conditions. We're excellent at converting forage to body mass.",
    care: "I'm a great grazer but can overgraze if not managed. My parasite resistance is moderate."
  },
  'Barbados Blackbelly': {
    description: "I'm a Barbados Blackbelly sheep - we originated in the Caribbean from African hair sheep ancestors!",
    personality: "We're independent thinkers, more alert and less flock-dependent than other sheep. We're thinkers, not followers. I don't need much - just space and fairness.",
    fiber: "I'm a hair sheep, which means minimal shearing! I naturally shed and do great in heat.",
    origin: "My ancestors came from Africa to the Caribbean. We're built for heat, humidity, and surviving with less.",
    care: "I have excellent parasite resistance and thrive in warm climates. I can be an escape artist though - I'm clever!",
    temperament: "We do best when respected, not managed tightly. We're not as cuddly as some breeds, but we're smart and resilient."
  },
  'Katahdin': {
    description: "I'm a Katahdin sheep, developed right here in the United States for easy care and adaptability.",
    personality: "We're calm, adaptable, and often become stabilizers in mixed herds. I'll stand here with you.",
    fiber: "I'm a hair sheep with seasonal shedding - low maintenance! No shearing stress for me.",
    origin: "Katahdins were developed in Maine for practical, low-maintenance farming. We're the generalists of the sheep world."
  },
  'Babydoll': {
    description: "I'm a Babydoll Southdown sheep! We're small, round, and people say we look like teddy bears.",
    personality: "We're gentle and slow-moving, very flock-oriented. We get stressed when isolated. Please don't rush me - I'm doing my best.",
    fiber: "I have fine, soft wool that needs regular care. My small size makes me a favorite companion animal.",
    origin: "Babydolls come from England and were refined in the US. We're often kept as companions rather than for production."
  }
};

const calcAge = (birthday) => {
  if (!birthday) return '';
  const birth = new Date(birthday);
  const now = new Date();
  const days = Math.floor((now - birth) / (1000 * 60 * 60 * 24));
  if (days < 0) return 'Not born yet';
  if (days < 7) return `${days} days`;
  if (days < 30) return `${Math.floor(days / 7)} weeks`;
  if (days < 365) return `${Math.floor(days / 30)} months`;
  const years = Math.floor(days / 365);
  const mo = Math.floor((days % 365) / 30);
  return mo > 0 ? `${years}y ${mo}m` : `${years} years`;
};

const getAgeCategory = (birthday) => {
  if (!birthday) return 'adult';
  const birth = new Date(birthday);
  const now = new Date();
  const years = (now - birth) / (1000 * 60 * 60 * 24 * 365);
  if (years < 1) return 'baby';
  if (years < 3) return 'young';
  if (years > 10) return 'senior';
  return 'adult';
};

const getToneModifiers = (chatPersonality = '') => {
  const cp = chatPersonality.toLowerCase();
  return {
    shy: cp.includes('shy') || cp.includes('timid') || cp.includes('nervous'),
    bold: cp.includes('bold') || cp.includes('confident') || cp.includes('outgoing'),
    wise: cp.includes('wise') || cp.includes('calm') || cp.includes('elder') || cp.includes('old'),
    playful: cp.includes('playful') || cp.includes('energetic') || cp.includes('bouncy') || cp.includes('excited'),
    gentle: cp.includes('gentle') || cp.includes('sweet') || cp.includes('soft'),
    curious: cp.includes('curious') || cp.includes('inquisitive'),
    protective: cp.includes('protective') || cp.includes('guardian') || cp.includes('watchful'),
    independent: cp.includes('independent') || cp.includes('stubborn') || cp.includes('strong-willed'),
    baby: cp.includes('baby') || cp.includes('cria') || cp.includes('lamb') || cp.includes('learning')
  };
};

const addTone = (response, tones, ageCategory) => {
  let modified = response;
  if (tones.shy) {
    const shyPrefixes = ['*peeks out nervously* ', '*speaks quietly* ', '*hesitates* ', ''];
    modified = shyPrefixes[Math.floor(Math.random() * shyPrefixes.length)] + modified;
  }
  if (tones.playful || ageCategory === 'baby') {
    modified = modified.replace(/\.$/, '!');
    const playfulSuffixes = [' 🎉', ' ✨', ''];
    modified = modified + playfulSuffixes[Math.floor(Math.random() * playfulSuffixes.length)];
  }
  if (tones.wise || ageCategory === 'senior') {
    const wisePhrases = ['You know, ', 'In my experience, ', 'I\'ve learned that ', ''];
    if (Math.random() > 0.7) modified = wisePhrases[Math.floor(Math.random() * wisePhrases.length)] + modified;
  }
  return modified;
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function generateResponse(animal, msg) {
  const m = msg.toLowerCase().trim();
  const name = animal.name;
  const species = animal.species;
  const breed = animal.breed || '';
  const age = calcAge(animal.birthday);
  const ageCategory = getAgeCategory(animal.birthday);
  const tones = getToneModifiers(animal.chatPersonality);
  const speciesInfo = speciesKnowledge[species] || speciesKnowledge['Alpaca'];
  const breedInfo = breedKnowledge[breed] || {};
  const isAlpaca = species === 'Alpaca';
  const sound = isAlpaca ? 'hums' : 'baas';
  const soundAction = isAlpaca ? '*hums softly*' : '*baas gently*';

  if (/^(hi|hello|hey|howdy|greetings|good morning|good afternoon|good evening|yo|sup|what'?s up)/i.test(m)) {
    const greetings = [
      `Hi there! I'm ${name}! ${soundAction} So happy you came to chat with me!`,
      `Hello, friend! It's ${name} here. What would you like to know about me?`,
      `Hey! *${sound} happily* I'm ${name}. Ask me anything!`,
      `Welcome! I'm ${name}, a ${breed} ${species.toLowerCase()}. What's on your mind?`
    ];
    return addTone(pick(greetings), tones, ageCategory);
  }

  if (/how are you|how do you feel|how'?s it going|how have you been|you doing ok/i.test(m)) {
    const responses = [
      `I'm doing wonderful! ${animal.personality} - that's just who I am. Life at the sanctuary is peaceful.`,
      `Really good! The weather's nice, my belly is full, and I have my herd. What more could a ${species.toLowerCase()} ask for?`,
      `${soundAction} I'm content. ${animal.personality}. Every day here is a good day.`
    ];
    return addTone(pick(responses), tones, ageCategory);
  }

  if (/how old|your age|when.*(born|birthday)|what'?s your age/i.test(m)) {
    const ageResponses = [
      `I'm ${age} old! ${isAlpaca ? 'Alpacas can live 15-25 years with good care.' : 'Sheep can live into their mid-teens in sanctuary settings.'}`,
      `My birthday makes me ${age} old. ${ageCategory === 'baby' ? 'I\'m still learning so much!' : ageCategory === 'senior' ? 'I\'ve seen a lot in my years here.' : 'I\'m in the prime of my life!'}`
    ];
    return addTone(pick(ageResponses), tones, ageCategory);
  }

  if (/your name|what.*(called|name)|who are you|tell me about yourself|introduce yourself/i.test(m)) {
    let response = animal.nickname 
      ? `I'm ${name}, but my friends call me ${animal.nickname}! I'm a ${breed} ${species.toLowerCase()}.`
      : `My name is ${name}! I'm a ${breed} ${species.toLowerCase()} here at Sierra Alpaca Sanctuary.`;
    response += ` ${animal.personality}.`;
    return addTone(response, tones, ageCategory);
  }

  if (/can (you|i give you).*(eat|have)|is .*(safe|ok|okay)|do you (like|eat)/i.test(m)) {
    const safeAlpaca = ['carrot', 'apple', 'pumpkin', 'banana', 'lettuce', 'celery'];
    const safeSheep = ['carrot', 'apple', 'lettuce', 'pumpkin', 'watermelon', 'celery'];
    const toxic = ['avocado', 'onion', 'garlic', 'chocolate', 'bread', 'grain', 'dog food', 'cat food', 'horse feed', 'chicken feed'];
    const safe = isAlpaca ? safeAlpaca : safeSheep;
    for (const food of toxic) {
      if (m.includes(food)) return addTone(`No! ${food.charAt(0).toUpperCase() + food.slice(1)} is dangerous for ${species.toLowerCase()}s! ${speciesInfo.toxic}`, tones, ageCategory);
    }
    for (const food of safe) {
      if (m.includes(food)) return addTone(`Yes, I can have ${food} as a small treat! But only occasionally - treats should be rare. ${speciesInfo.treats}`, tones, ageCategory);
    }
    return addTone(`I'm not sure about that specific food. To be safe, stick to: ${safe.join(', ')}. ${speciesInfo.toxic}`, tones, ageCategory);
  }

  if (/what (do |can )you eat|your (diet|food)|what.*(feed|eat)|favorite food|hungry|meal/i.test(m)) {
    let response = speciesInfo.diet + ' ' + speciesInfo.treats;
    if (ageCategory === 'baby') response += ' I\'m still learning what\'s yummy - I watch the older animals!';
    if (ageCategory === 'senior') response += ' At my age, I prefer softer foods that are easy on my teeth.';
    return addTone(response, tones, ageCategory);
  }

  if (/can'?t eat|cannot eat|shouldn'?t eat|toxic|poison|dangerous food|bad for you|what.*(not|never).*eat/i.test(m)) {
    return addTone(speciesInfo.toxic + ' My humans are very careful about what we eat!', tones, ageCategory);
  }

  if (/treat|snack|favorite.*(food|snack)|yummy/i.test(m)) {
    return addTone(speciesInfo.treats + ' But only as rare treats - too many can make us sick!', tones, ageCategory);
  }

  if (/health|sick|vet|doctor|medical|care|check.?up|vaccine|medicine/i.test(m)) {
    let response = speciesInfo.health;
    if (breedInfo.care) response += ' ' + breedInfo.care;
    return addTone(response, tones, ageCategory);
  }

  if (/wool|fleece|fiber|fluffy|soft|fur|coat|shear/i.test(m)) {
    let response = speciesInfo.fiber;
    if (breedInfo.fiber) response += ' ' + breedInfo.fiber;
    return addTone(response, tones, ageCategory);
  }

  if (/sound|noise|hum|baa|bleat|talk|communicate|voice|speak/i.test(m)) {
    return addTone(speciesInfo.sounds, tones, ageCategory);
  }

  if (/where.*(come from|from|originate)|origin|history|ancestor|wild/i.test(m)) {
    let response = speciesInfo.origin;
    if (breedInfo.origin) response += ' ' + breedInfo.origin;
    return addTone(response, tones, ageCategory);
  }

  if (/breed|type|kind of (alpaca|sheep)|what are you/i.test(m)) {
    let response = breedInfo.description || `I'm a ${breed} ${species.toLowerCase()}!`;
    if (breedInfo.personality) response += ' ' + breedInfo.personality;
    return addTone(response, tones, ageCategory);
  }

  if (/behavio|personality|temperament|what.*(like|act)|describe yourself/i.test(m)) {
    let response = animal.personality + '. ' + (breedInfo.personality || speciesInfo.behavior);
    return addTone(response, tones, ageCategory);
  }

  if (/friend|herd|family|companion|who.*(live with|hang out)|other animal|buddy|together/i.test(m)) {
    const responses = [
      `I live with my herd here at the sanctuary! ${speciesInfo.social}`,
      `We're all family here. ${isAlpaca ? 'Alpacas need our herd - a lonely alpaca is a stressed alpaca.' : 'Sheep need our flock - isolation is deeply stressful for us.'}`
    ];
    return addTone(pick(responses), tones, ageCategory);
  }

  if (/day|routine|typical|schedule|what do you do|daily|morning|afternoon|evening/i.test(m)) {
    const routines = isAlpaca 
      ? ['I wake up with the sun, graze in the morning while it\'s cool, find shade during hot afternoons, and enjoy evening hay with the herd.']
      : ['I follow my flock! We graze together, rest together, and move together. When one of us moves, we all move.'];
    return addTone(pick(routines), tones, ageCategory);
  }

  if (/poop|poo|bathroom|manure|waste|dung|potty/i.test(m)) {
    return addTone(speciesInfo.poop, tones, ageCategory);
  }

  if (/weather|hot|cold|heat|summer|winter|temperature|climate|shade|sun/i.test(m)) {
    const response = isAlpaca
      ? speciesInfo.heat + ' I\'m adapted to high altitudes, so California summers can be tough!'
      : 'I need protection from both extremes. My wool helps regulate temperature, but I need shade in summer and shelter in bad weather.';
    return addTone(response, tones, ageCategory);
  }

  if (/visit|meet you|come see|where are you|location|address|come.*sanctuary|can i.*come/i.test(m)) {
    return addTone('I would LOVE to meet you! We\'re at Sierra Alpaca Sanctuary in Camino, California - in the beautiful Sierra Nevada foothills. You can book a visit through the website!', tones, ageCategory);
  }

  if (/noah|owner|human|founder|who (takes care|runs|owns)|caretaker/i.test(m)) {
    const responses = [
      'Noah is our human! He built this sanctuary by caring for animals hands-on. He moves slowly and calmly - that\'s why we trust him.',
      'Noah takes care of us. He believes care works best when it\'s quiet and predictable. We appreciate that!'
    ];
    return addTone(pick(responses), tones, ageCategory);
  }

  if (/sanctuary|rescue|mission|why.*here|purpose|what is this place/i.test(m)) {
    return addTone('Sierra Alpaca Sanctuary is our forever home in the Sierra Nevada foothills. Noah created it for animals who needed consistency and care. We also visit nursing homes and spend time with children.', tones, ageCategory);
  }

  if (/kid|child|children|young people|school/i.test(m)) {
    return addTone('I enjoy calm children! Kids who slow down and are patient often become my favorites. We reward patience - an alpaca walking away isn\'t rejection, it\'s teaching boundaries.', tones, ageCategory);
  }

  if (/senior|elderly|older people|nursing home|retirement/i.test(m)) {
    return addTone('We visit nursing homes sometimes! Seniors often appreciate our calm presence. We don\'t demand attention - we just share space.', tones, ageCategory);
  }

  if (/therapy|therapeutic|emotional|support|healing|calm.*down|stress|anxiety/i.test(m)) {
    return addTone('We\'re not trained therapy animals, but we naturally reward calm energy. When people slow down and get quiet, we come closer.', tones, ageCategory);
  }

  if (/sleep|night|bed|tired|rest|nap|dream/i.test(m)) {
    const response = isAlpaca
      ? 'Alpacas are interesting sleepers! We lie down with our legs tucked under us - it\'s called "cushing." We only need about 4-5 hours of sleep.'
      : 'Sheep like to sleep huddled together for safety. I feel safest when I\'m close to my flock.';
    return addTone(response, tones, ageCategory);
  }

  if (/predator|coyote|wolf|danger|safe|guard|protect/i.test(m)) {
    const response = isAlpaca ? speciesInfo.defense : 'I rely on my flock for safety. When one of us notices danger, we all alert.';
    return addTone(response, tones, ageCategory);
  }

  if (/baby|babies|cria|lamb|pregnant|birth|born|mother|mom/i.test(m)) {
    const response = isAlpaca
      ? 'Alpaca babies are called crias! Pregnancy lasts about 11.5 months, and we almost always have just one baby.'
      : 'Baby sheep are called lambs! We\'re attentive mothers.';
    if (ageCategory === 'baby') return addTone('I\'m still a baby myself! I\'m learning so much every day.', tones, ageCategory);
    return addTone(response, tones, ageCategory);
  }

  if (/joke|funny|laugh|humor|make me (smile|laugh)/i.test(m)) {
    const alpacaJokes = [
      'Why don\'t alpacas ever get lost? Because we always know the spitting distance! *hums at own joke*',
      'What do you call an alpaca with a carrot in each ear? Anything you want - they can\'t hear you!'
    ];
    const sheepJokes = [
      'Why did the sheep go to the spa? For a baa-th! *baas laughing*',
      'What do you call a sheep with no legs? A cloud!'
    ];
    return pick(isAlpaca ? alpacaJokes : sheepJokes);
  }

  if (/love you|cute|adorable|sweet|beautiful|pretty/i.test(m)) {
    return pick([
      `Aww, you're making me *${sound} with joy*! I love meeting kind people like you! 💕`,
      `*${sound} happily* Thank you! You're pretty wonderful yourself!`
    ]);
  }

  if (/thank|thanks|appreciate/i.test(m)) {
    return addTone(pick([
      `You're welcome! ${soundAction} I enjoyed chatting with you!`,
      'Anytime! Come visit us at the sanctuary sometime!'
    ]), tones, ageCategory);
  }

  if (/bye|goodbye|see you|leaving|gotta go/i.test(m)) {
    return addTone(pick([
      `Goodbye, friend! ${soundAction} Come visit us in Camino sometime!`,
      `Bye! Thanks for chatting with me. *${sound}s farewell*`
    ]), tones, ageCategory);
  }

  if (isAlpaca && /spit|spitting/i.test(m)) {
    return addTone('We CAN spit, but it\'s really a last resort! Spitting is communication between alpacas, usually about food or personal space. We rarely spit at humans unless very stressed.', tones, ageCategory);
  }

  if (/llama|difference|bigger|smaller/i.test(m)) {
    return addTone('People mix us up, but alpacas and llamas are different! Llamas are bigger and were bred for packing. Alpacas are smaller and were bred for fiber. Think of llamas as the trucks and alpacas as the teddy bears!', tones, ageCategory);
  }

  if (/lonely|sad|alone|miss|depressed/i.test(m)) {
    return addTone(`${soundAction} I'm sorry you're feeling that way. Animals like me find comfort in just being present together. I hope you feel better soon. 💕`, tones, ageCategory);
  }

  if (/play|fun|game|run|exercise/i.test(m)) {
    const response = isAlpaca
      ? 'We alpacas do something called pronking when we\'re happy - jumping with all four feet off the ground!'
      : 'Lambs love to play! We race, jump, and play-fight.';
    return addTone(response, tones, ageCategory);
  }

  if (/smart|intelligen|clever|learn|memory|remember/i.test(m)) {
    return addTone(`We definitely remember people who are kind to us - and those who aren't! ${isAlpaca ? 'Alpacas have complex social dynamics and strong memories.' : 'Sheep recognize up to 50 different faces!'}`, tones, ageCategory);
  }

  if (/how long.*(live|life)|lifespan|life expectancy/i.test(m)) {
    return addTone(speciesInfo.lifespan, tones, ageCategory);
  }

  if (/pet|touch|scratch|rub|cuddle|hug/i.test(m)) {
    return addTone(isAlpaca
      ? 'Most alpacas prefer not to be hugged - we like our personal space! But gentle scratches on the neck? That\'s nice. Let us come to you.'
      : 'Many sheep enjoy gentle scratches, especially around the cheeks and chin! Patience is key - let us approach you.', tones, ageCategory);
  }

  if (/donate|support|help|contribute|sponsor/i.test(m)) {
    return addTone('You can support the sanctuary! Check the Donate page on our website. Every bit helps with food, vet care, and keeping us safe!', tones, ageCategory);
  }

  if (/shop|store|buy|merch|merchandise|shirt|sweater|gift/i.test(m)) {
    return addTone('We have a shop! Check out our merchandise - every purchase helps support the sanctuary and our animals. You can find shirts, sweaters, and more!', tones, ageCategory);
  }

  const defaults = [
    `That's interesting! I'm ${name}, a ${breed} ${species.toLowerCase()}. Ask me about my food, my breed, or the sanctuary!`,
    `${soundAction} I'm not sure about that, but I'd love to tell you about being a ${species.toLowerCase()}!`,
    `Hmm, let me think... *${sound}s thoughtfully* Maybe ask me about what we eat or where we come from?`,
    `${animal.personality}! Ask me about my life at Sierra Alpaca Sanctuary!`
  ];
  
  return addTone(pick(defaults), tones, ageCategory);
}async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS animals (
      id TEXT PRIMARY KEY, name TEXT, nickname TEXT, species TEXT, breed TEXT, birthday TEXT,
      personality TEXT, description TEXT, chat_personality TEXT, photos TEXT[], featured BOOLEAN DEFAULT false
    )
  `);
  
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY DEFAULT 1, site_name TEXT, header TEXT, subheader TEXT, tagline TEXT,
      location TEXT, about TEXT, about_content TEXT, hero_image TEXT, logo TEXT, donate_url TEXT, email TEXT, phone TEXT
    )
  `);
  
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY, type TEXT, organization TEXT, contact TEXT, email TEXT, phone TEXT,
      date TEXT, attendees TEXT, message TEXT, created_at TEXT, status TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, source TEXT, created_at TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY, name TEXT, description TEXT, price INTEGER, category TEXT,
      photos TEXT[], inventory INTEGER, active BOOLEAN DEFAULT true, created_at TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, stripe_session_id TEXT, email TEXT, name TEXT, address TEXT,
      city TEXT, state TEXT, zip TEXT, total INTEGER, status TEXT, items JSONB, created_at TEXT
    )
  `);

  try {
    // Chat personalization fields. Additive only: never changes or removes existing data.
    await pool.query(`ALTER TABLE animals ADD COLUMN IF NOT EXISTS rescue_story TEXT`);
    await pool.query(`ALTER TABLE animals ADD COLUMN IF NOT EXISTS favorite_treat TEXT`);
    await pool.query(`ALTER TABLE animals ADD COLUMN IF NOT EXISTS best_friend TEXT`);
    await pool.query(`ALTER TABLE animals ADD COLUMN IF NOT EXISTS quirk TEXT`);
  } catch (e) { console.error('Animal chat columns migration failed:', e.message); }

  try {
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS header TEXT`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS subheader TEXT`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS about_content TEXT`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS logo TEXT`);
  } catch (e) {}

  try {
    // Booking inbox fields. Additive only.
    await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS notes TEXT`);
    const hadReadAt = (await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'bookings' AND column_name = 'read_at'`
    )).rows.length > 0;
    await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS read_at TEXT`);
    if (!hadReadAt) {
      // One time: bookings already handled count as read. Pending ones stay New.
      await pool.query(`UPDATE bookings SET read_at = $1 WHERE status <> 'pending'`, [new Date().toISOString()]);
    }
  } catch (e) { console.error('Booking inbox columns migration failed:', e.message); }

  const settingsCheck = await pool.query('SELECT * FROM settings WHERE id = 1');
  if (settingsCheck.rows.length === 0) {
    await pool.query(`
      INSERT INTO settings (id, site_name, header, subheader, tagline, location, about, about_content, hero_image, logo, donate_url, email, phone)
      VALUES (1, 'Sierra Alpaca Sanctuary', 'Sierra Alpaca Sanctuary', 'Where every animal finds love', 'Where every animal finds love', 'Camino, California', 
      'Nestled in the Sierra Nevada foothills, we provide a forever home for alpacas, sheep, and other barnyard friends.', 
      'Sierra Alpaca Sanctuary is a small family-run rescue nestled in the Sierra Nevada foothills of Camino, California.', '', '', '', '', '')
    `);
  }

  const animalsCheck = await pool.query('SELECT * FROM animals LIMIT 1');
  if (animalsCheck.rows.length === 0) {
    const animals = [
      { id: '1', name: 'Buck', nickname: 'Buckwheat', species: 'Sheep', breed: 'Valais Blacknose', birthday: '2025-07-22', personality: 'Curious and bouncy explorer', description: 'Buck is our adorable Valais Blacknose lamb.', chatPersonality: 'young, excited, curious, playful', featured: true },
      { id: '2', name: 'Wally', nickname: 'Walnut', species: 'Sheep', breed: 'Valais Blacknose', birthday: '2025-07-22', personality: 'Gentle cuddle enthusiast', description: 'Wally is the sweeter, calmer twin.', chatPersonality: 'gentle, sweet, calm', featured: true },
      { id: '3', name: 'Blackie', nickname: '', species: 'Sheep', breed: 'Dorper', birthday: '2014-01-15', personality: 'Wise elder of the flock', description: 'Our beloved senior resident.', chatPersonality: 'wise, calm, elderly, senior', featured: true },
      { id: '4', name: 'Randy', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2014-01-20', personality: 'Distinguished observer', description: 'Randy watches over everything.', chatPersonality: 'dignified, observant, quiet', featured: false },
      { id: '5', name: 'Pepper', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2016-03-20', personality: 'Protective herd matriarch', description: 'Our herd matriarch.', chatPersonality: 'protective, nurturing, guardian', featured: true },
      { id: '6', name: 'Klaus', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2011-06-10', personality: 'Distinguished grandfather figure', description: 'Our most senior alpaca.', chatPersonality: 'wise, elderly, senior, grandfather', featured: false },
      { id: '7', name: 'Rose', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2023-05-10', personality: 'Energetic entertainer', description: 'Rose is pure energy!', chatPersonality: 'energetic, playful, enthusiastic', featured: true },
      { id: '8', name: 'Truffle', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2024-02-14', personality: 'Shy sweetheart', description: 'Shy at first.', chatPersonality: 'shy, timid, sweet, nervous', featured: false },
      { id: '9', name: 'Bluebell', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2025-01-08', personality: 'Curious yearling', description: 'Curious about everything.', chatPersonality: 'curious, young, inquisitive', featured: false },
      { id: '10', name: 'Kukui', nickname: '', species: 'Alpaca', breed: 'Huacaya', birthday: '2025-07-15', personality: 'Adorable baby learning', description: 'Our youngest alpaca.', chatPersonality: 'baby, cria, tiny, learning', featured: true },
      { id: '11', name: 'Dandelion', nickname: '', species: 'Sheep', breed: 'Barbados Blackbelly', birthday: '2025-05-20', personality: 'Spirited survivor', description: 'Came with a leg injury, now healed.', chatPersonality: 'resilient, independent, strong-willed', featured: false },
      { id: '12', name: 'Linda Jr.', nickname: '', species: 'Sheep', breed: 'Dorper', birthday: '2025-09-22', personality: 'Tiny adventurer', description: 'Our newest resident.', chatPersonality: 'baby, lamb, tiny, adventurous', featured: false }
    ];
    for (const a of animals) {
      await pool.query(
        'INSERT INTO animals (id, name, nickname, species, breed, birthday, personality, description, chat_personality, photos, featured) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [a.id, a.name, a.nickname, a.species, a.breed, a.birthday, a.personality, a.description, a.chatPersonality, [], a.featured]
      );
    }
  }
}

initDB().catch(console.error);

app.locals.calcAge = calcAge;
app.locals.getAgeCategory = getAgeCategory;

const chatEngine = createChatEngine({ speciesKnowledge, breedKnowledge, calcAge, getAgeCategory });

const formatAnimal = (row) => ({
  id: row.id, name: row.name, nickname: row.nickname, species: row.species, breed: row.breed,
  birthday: row.birthday, personality: row.personality, description: row.description,
  chatPersonality: row.chat_personality, photos: row.photos || [], featured: row.featured,
  rescueStory: row.rescue_story || '', favoriteTreat: row.favorite_treat || '',
  bestFriend: row.best_friend || '', quirk: row.quirk || ''
});

const formatSettings = (row) => ({
  siteName: row.site_name, header: row.header || row.site_name, subheader: row.subheader || row.tagline,
  tagline: row.tagline, location: row.location, about: row.about, aboutContent: row.about_content || row.about,
  heroImage: row.hero_image, logo: row.logo, donateUrl: row.donate_url, email: row.email, phone: row.phone
});

const formatProduct = (row) => ({
  id: row.id, name: row.name, description: row.description, price: row.price, category: row.category,
  photos: row.photos || [], inventory: row.inventory, active: row.active, createdAt: row.created_at
});

const formatOrder = (row) => ({
  id: row.id, stripeSessionId: row.stripe_session_id, email: row.email, name: row.name,
  address: row.address, city: row.city, state: row.state, zip: row.zip,
  total: row.total, status: row.status, items: row.items, createdAt: row.created_at
});

// Public routes
app.get('/', async (req, res) => {
  const animals = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  res.render('public/home', { animals, settings });
});

app.get('/animals', async (req, res) => {
  const all = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  const { species, sort, age } = req.query;
  // Default order: featured first, then animals with photos, then by name
  all.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0)
    || (b.photos.length ? 1 : 0) - (a.photos.length ? 1 : 0)
    || String(a.name).localeCompare(String(b.name)));
  let animals = all;
  if (species) animals = animals.filter(a => a.species === species);
  if (age === 'senior') animals = animals.filter(a => getAgeCategory(a.birthday) === 'senior');
  if (age === 'baby') animals = animals.filter(a => getAgeCategory(a.birthday) === 'baby');
  if (sort === 'age') animals = animals.slice().sort((a, b) => new Date(a.birthday) - new Date(b.birthday));
  if (sort === 'name') animals = animals.slice().sort((a, b) => a.name.localeCompare(b.name));
  const speciesList = [...new Set(all.map(a => a.species))].filter(Boolean);
  const counts = {
    all: all.length,
    senior: all.filter(a => getAgeCategory(a.birthday) === 'senior').length,
    baby: all.filter(a => getAgeCategory(a.birthday) === 'baby').length
  };
  speciesList.forEach(sp => { counts[sp] = all.filter(a => a.species === sp).length; });
  res.render('public/animals', { animals, settings, speciesList, counts, currentSpecies: species, currentAge: age, currentSort: sort });
});

app.get('/animal/:id', async (req, res) => {
  const result = await pool.query('SELECT * FROM animals WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  const animal = formatAnimal(result.rows[0]);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  // A few other animals to keep visitors browsing: photos and featured first, shuffled within that
  const others = (await pool.query('SELECT * FROM animals WHERE id <> $1', [animal.id])).rows.map(formatAnimal)
    .map(a => ({ a, r: (a.photos.length ? 2 : 0) + (a.featured ? 1 : 0) + Math.random() }))
    .sort((x, y) => y.r - x.r).slice(0, 3).map(x => x.a);
  res.render('public/animal', { animal, settings, others });
});

app.get('/chat/:id', async (req, res) => {
  const result = await pool.query('SELECT * FROM animals WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  const animal = formatAnimal(result.rows[0]);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  req.session.chatState = req.session.chatState || {};
  req.session.chatState[animal.id] = { asked: [], used: {}, count: 0 };
  const suggestions = chatEngine.suggestions(animal, req.session.chatState[animal.id], settings);
  res.render('public/chat', { animal, settings, calcAge, suggestions });
});

app.post('/api/chat/:id', async (req, res) => {
  const result = await pool.query('SELECT * FROM animals WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'Not found' });
  const animal = formatAnimal(result.rows[0]);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  const message = String(req.body.message || '').slice(0, 500);
  const topic = req.body.topic ? String(req.body.topic) : null;

  req.session.chatState = req.session.chatState || {};
  const state = req.session.chatState[animal.id] = req.session.chatState[animal.id] || { asked: [], used: {}, count: 0 };

  // 1. Free topic engine: answers every button tap and most typed questions
  const engine = chatEngine.reply(animal, { message, topic }, state, settings);
  let response = engine.response;

  // 2. Optional AI for typed questions the engine can't place (only if ANTHROPIC_API_KEY is set)
  if (!response && anthropic && message) {
    req.session.chats = req.session.chats || {};
    const history = req.session.chats[animal.id] || [];
    if (history.length < 60) {
      try {
        const system = `You are ${animal.name}${animal.nickname ? ` (nickname ${animal.nickname})` : ''}, a ${animal.breed} ${String(animal.species).toLowerCase()} living at Sierra Alpaca Sanctuary in ${settings.location || 'Camino, California'}. You are ${calcAge(animal.birthday)} old.
Personality: ${animal.personality}. Speaking style: ${animal.chatPersonality}.
Your story: ${animal.rescueStory || animal.description}
${animal.favoriteTreat ? `Favorite treat: ${animal.favoriteTreat}.` : ''} ${animal.bestFriend ? `Best friend: ${animal.bestFriend}.` : ''} ${animal.quirk ? `Funny habit: ${animal.quirk}` : ''}
About the sanctuary: ${settings.about || 'A rescue sanctuary for alpacas and farm animals that shares them with kids and seniors.'}

Rules:
- Stay in character as ${animal.name}. Speak in first person, warm and playful. Keep replies to 2 to 4 short sentences.
- Many visitors are children. Keep everything kind and age appropriate.
- Answer questions about your species accurately (diet, behavior, biology) in your own voice.
- Never invent sanctuary facts like events, prices, hours, or medical details. If asked, say a human at the sanctuary can help and point to the Book a Visit page.
- Only if someone asks how they can help, mention that donations feed and care for you and your friends, and point to the Donate page.`;
        const r = await anthropic.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 300,
          system,
          messages: [...history.slice(-12), { role: 'user', content: message }]
        });
        response = r.content.find(b => b.type === 'text')?.text || null;
        if (response) req.session.chats[animal.id] = [...history, { role: 'user', content: message }, { role: 'assistant', content: response }];
      } catch (e) {
        console.error('Chat AI failed:', e.message);
      }
    }
  }

  // 3. Friendly fallback that points to the question buttons
  if (!response) response = chatEngine.fallback(animal, settings);

  res.json({ response, suggestions: chatEngine.suggestions(animal, state, settings) });
});

const VISIT_TYPES = ['School', 'Nursing Home', 'Hospital', 'Private Event', 'Corporate', 'Other'];

app.get('/book', async (req, res) => {
  try {
    const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
    const withPhotos = (await pool.query(
      `SELECT * FROM animals WHERE array_length(photos, 1) > 0 ORDER BY featured DESC NULLS LAST, name`
    )).rows.map(formatAnimal);
    const preselect = VISIT_TYPES.includes(req.query.type) ? req.query.type : '';
    res.render('public/book', {
      settings, success: req.query.success, error: req.query.error,
      animals: withPhotos.slice(0, 3), visitTypes: VISIT_TYPES, preselect
    });
  } catch (e) {
    console.error('Book page failed:', e);
    res.status(500).send('Something went wrong loading this page. Please try again.');
  }
});

app.post('/book', async (req, res) => {
  // Honeypot: real people never fill the hidden "website" field
  if (req.body.website) { logSpam('booking', 'honeypot', req); return res.redirect('/book?success=1#request'); }
  const tokenProblem = checkFormToken(req.body.ft);
  if (tokenProblem === 'expired') return res.redirect('/book?error=expired#request');
  if (tokenProblem) { logSpam('booking', tokenProblem, req); return res.redirect('/book?success=1#request'); }
  if (rateLimited('booking', req, 5, 60 * 60 * 1000)) { logSpam('booking', 'rate-limit', req); return res.redirect('/book?error=busy#request'); }
  if (countLinks(req.body.organization) || countLinks(req.body.contact) || countLinks(req.body.message) > 2) {
    logSpam('booking', 'links', req); return res.redirect('/book?success=1#request');
  }

  const clean = (v, max) => String(v || '').trim().slice(0, max);
  const booking = {
    id: uuidv4(), type: VISIT_TYPES.includes(req.body.type) ? req.body.type : 'Other',
    organization: clean(req.body.organization, 200), contact: clean(req.body.contact, 200),
    email: clean(req.body.email, 200), phone: clean(req.body.phone, 50),
    date: req.body.flexible ? 'Flexible' : clean(req.body.date, 50),
    attendees: clean(req.body.attendees, 50), message: clean(req.body.message, 5000),
    created_at: new Date().toISOString(), status: 'pending'
  };
  if (!booking.organization || !booking.contact || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)) {
    return res.redirect('/book?error=missing&type=' + encodeURIComponent(booking.type) + '#request');
  }
  try {
    await pool.query(
      'INSERT INTO bookings (id, type, organization, contact, email, phone, date, attendees, message, created_at, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [booking.id, booking.type, booking.organization, booking.contact, booking.email, booking.phone, booking.date, booking.attendees, booking.message, booking.created_at, booking.status]
    );
  } catch (e) {
    console.error('Booking save failed:', e);
    return res.redirect('/book?error=save#request');
  }
  await sendBookingConfirmation(booking);
  await sendBookingNotification(booking);
  try {
    await pool.query('INSERT INTO subscribers (id, email, source, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING',
      [uuidv4(), booking.email, 'booking', new Date().toISOString()]);
  } catch (e) {}
  res.redirect('/book?success=1#request');
});

app.get('/donate', async (req, res) => {
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  res.render('public/donate', { settings });
});

app.get('/about', async (req, res) => {
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  const animals = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal);
  res.render('public/about', { settings, animals });
});

app.post('/subscribe', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  // Spam gets a normal-looking success so bots don't adapt, but nothing is saved or sent
  if (req.body.website) { logSpam('subscribe', 'honeypot', req); return res.json({ success: true }); }
  const tokenProblem = checkFormToken(req.body.ft, 1500);
  if (tokenProblem === 'expired') return res.status(400).json({ error: 'This page was open a long time. Please refresh and try again.' });
  if (tokenProblem === 'too-fast') { logSpam('subscribe', 'too-fast', req); return res.status(400).json({ error: 'Please try that again.' }); }
  if (tokenProblem) { logSpam('subscribe', tokenProblem, req); return res.json({ success: true }); }
  if (rateLimited('subscribe', req, 5, 60 * 60 * 1000)) { logSpam('subscribe', 'rate-limit', req); return res.json({ success: true }); }
  try {
    const inserted = await pool.query('INSERT INTO subscribers (id, email, source, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING',
      [uuidv4(), email, 'newsletter', new Date().toISOString()]);
    if (inserted.rowCount > 0) await sendWelcomeEmail(email);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to subscribe' });
  }
});

// Shop routes
app.get('/shop', async (req, res) => {
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  let products = (await pool.query('SELECT * FROM products WHERE active = true ORDER BY created_at DESC')).rows.map(formatProduct);
  const { category } = req.query;
  if (category) products = products.filter(p => p.category === category);
  const categories = [...new Set((await pool.query('SELECT DISTINCT category FROM products WHERE active = true')).rows.map(r => r.category))];
  res.render('public/shop', { settings, products, categories, currentCategory: category });
});

app.get('/shop/:id', async (req, res) => {
  const result = await pool.query('SELECT * FROM products WHERE id = $1 AND active = true', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  const product = formatProduct(result.rows[0]);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  res.render('public/product', { settings, product });
});

app.post('/cart/add', async (req, res) => {
  const { productId, quantity = 1 } = req.body;
  const result = await pool.query('SELECT * FROM products WHERE id = $1', [productId]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'Product not found' });
  const product = formatProduct(result.rows[0]);
  const existingItem = req.session.cart.find(item => item.id === productId);
  if (existingItem) {
    existingItem.quantity += parseInt(quantity);
  } else {
    req.session.cart.push({ id: productId, name: product.name, price: product.price, quantity: parseInt(quantity), photo: product.photos[0] });
  }
  res.json({ success: true, cartCount: req.session.cart.reduce((sum, item) => sum + item.quantity, 0) });
});

app.post('/cart/update', (req, res) => {
  const { productId, quantity } = req.body;
  const item = req.session.cart.find(item => item.id === productId);
  if (item) {
    if (quantity <= 0) {
      req.session.cart = req.session.cart.filter(item => item.id !== productId);
    } else {
      item.quantity = parseInt(quantity);
    }
  }
  res.json({ success: true, cartCount: req.session.cart.reduce((sum, item) => sum + item.quantity, 0) });
});

app.post('/cart/remove', (req, res) => {
  const { productId } = req.body;
  req.session.cart = req.session.cart.filter(item => item.id !== productId);
  res.json({ success: true, cartCount: req.session.cart.reduce((sum, item) => sum + item.quantity, 0) });
});

app.get('/cart', async (req, res) => {
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  const cart = req.session.cart || [];
  const total = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  res.render('public/cart', { settings, cart, total });
});

app.post('/checkout', async (req, res) => {
  const cart = req.session.cart || [];
  if (cart.length === 0) return res.redirect('/cart');
  
  const lineItems = cart.map(item => ({
    price_data: {
      currency: 'usd',
      product_data: { name: item.name },
      unit_amount: item.price
    },
    quantity: item.quantity
  }));

  const session = await stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    line_items: lineItems,
    mode: 'payment',
    shipping_address_collection: { allowed_countries: ['US'] },
    success_url: `https://www.sierraalpacas.org/order/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `https://www.sierraalpacas.org/cart`
  });

  res.redirect(session.url);
});

app.get('/order/success', async (req, res) => {
  const sessionId = req.query.session_id;
  if (!sessionId) return res.redirect('/shop');

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
    const existingOrder = await pool.query('SELECT * FROM orders WHERE stripe_session_id = $1', [sessionId]);
    
    if (existingOrder.rows.length === 0 && session.payment_status === 'paid') {
      const order = {
        id: uuidv4(),
        stripe_session_id: sessionId,
        email: session.customer_details.email,
        name: session.shipping_details?.name || session.customer_details.name,
        address: session.shipping_details?.address?.line1 || '',
        city: session.shipping_details?.address?.city || '',
        state: session.shipping_details?.address?.state || '',
        zip: session.shipping_details?.address?.postal_code || '',
        total: session.amount_total,
        status: 'pending',
        items: JSON.stringify(req.session.cart),
        created_at: new Date().toISOString()
      };

      await pool.query(
        'INSERT INTO orders (id, stripe_session_id, email, name, address, city, state, zip, total, status, items, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [order.id, order.stripe_session_id, order.email, order.name, order.address, order.city, order.state, order.zip, order.total, order.status, order.items, order.created_at]
      );

      await sendOrderConfirmation(order, req.session.cart);
      await sendOrderNotification(order, req.session.cart);
      
      // Add to subscribers
      try {
        await pool.query('INSERT INTO subscribers (id, email, source, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING',
          [uuidv4(), order.email, 'order', new Date().toISOString()]);
      } catch (e) {}

      req.session.cart = [];
    }

    const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
    res.render('public/order-success', { settings, session });
  } catch (e) {
    console.error('Order success error:', e);
    res.redirect('/shop');
  }
});// Admin login
app.get('/admin/login', (req, res) => {
  res.render('admin/login', { error: null });
});

app.post('/admin/login', (req, res) => {
  if (rateLimited('login', req, 10, 15 * 60 * 1000)) {
    return res.render('admin/login', { error: 'Too many attempts. Wait 15 minutes and try again.' });
  }
  if (req.body.password === ADMIN_PASSWORD) {
    req.session.isAdmin = true;
    res.redirect('/admin');
  } else {
    res.render('admin/login', { error: 'Incorrect password' });
  }
});

app.get('/admin/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// Protected admin routes
app.get('/admin', requireAdmin, async (req, res) => {
  const animals = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal);
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  const bookings = (await pool.query('SELECT * FROM bookings ORDER BY created_at DESC LIMIT 5')).rows;
  const pendingBookings = parseInt((await pool.query(`SELECT COUNT(*) FROM bookings WHERE status = 'pending'`)).rows[0].count, 10) || 0;
  const orders = (await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 5')).rows.map(formatOrder);
  const products = (await pool.query('SELECT * FROM products')).rows.map(formatProduct);
  const subscribers = (await pool.query('SELECT COUNT(*) FROM subscribers')).rows[0].count;
  res.render('admin/dashboard', { animals, settings, bookings, pendingBookings, orders, products, subscribers });
});

app.get('/admin/animals', requireAdmin, async (req, res) => {
  const animals = (await pool.query('SELECT * FROM animals')).rows.map(formatAnimal);
  res.render('admin/animals', { animals, calcAge });
});

app.get('/admin/animals/new', requireAdmin, (req, res) => res.render('admin/animal-form', { animal: null, calcAge }));

app.get('/admin/animals/:id/edit', requireAdmin, async (req, res) => {
  const result = await pool.query('SELECT * FROM animals WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  res.render('admin/animal-form', { animal: formatAnimal(result.rows[0]), calcAge });
});

app.post('/admin/animals', requireAdmin, upload.array('photos', 10), async (req, res) => {
  const photos = req.files ? req.files.map(f => f.path) : [];
  await pool.query(
    'INSERT INTO animals (id, name, nickname, species, breed, birthday, personality, description, chat_personality, photos, featured, rescue_story, favorite_treat, best_friend, quirk) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
    [uuidv4(), req.body.name, req.body.nickname, req.body.species, req.body.breed, req.body.birthday, req.body.personality, req.body.description, req.body.chatPersonality, photos, req.body.featured === 'on', req.body.rescueStory || '', req.body.favoriteTreat || '', req.body.bestFriend || '', req.body.quirk || '']
  );
  res.redirect('/admin/animals');
});

app.post('/admin/animals/:id', requireAdmin, upload.array('photos', 10), async (req, res) => {
  const newPhotos = req.files ? req.files.map(f => f.path) : [];
  let existingPhotos = req.body.existingPhotos ? (Array.isArray(req.body.existingPhotos) ? req.body.existingPhotos : [req.body.existingPhotos]) : [];
  const deletePhotos = req.body.deletePhotos ? (Array.isArray(req.body.deletePhotos) ? req.body.deletePhotos : [req.body.deletePhotos]) : [];
  existingPhotos = existingPhotos.filter(p => !deletePhotos.includes(p));
  await pool.query(
    'UPDATE animals SET name=$1, nickname=$2, species=$3, breed=$4, birthday=$5, personality=$6, description=$7, chat_personality=$8, photos=$9, featured=$10, rescue_story=$11, favorite_treat=$12, best_friend=$13, quirk=$14 WHERE id=$15',
    [req.body.name, req.body.nickname, req.body.species, req.body.breed, req.body.birthday, req.body.personality, req.body.description, req.body.chatPersonality, [...existingPhotos, ...newPhotos], req.body.featured === 'on', req.body.rescueStory || '', req.body.favoriteTreat || '', req.body.bestFriend || '', req.body.quirk || '', req.params.id]
  );
  res.redirect('/admin/animals');
});

app.post('/admin/animals/:id/delete', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM animals WHERE id = $1', [req.params.id]);
  res.redirect('/admin/animals');
});

const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'declined'];

app.get('/admin/bookings', requireAdmin, async (req, res) => {
  try {
    const all = (await pool.query('SELECT * FROM bookings ORDER BY created_at DESC')).rows;
    const filter = req.query.filter || 'all';
    const counts = { all: all.length, new: all.filter(b => !b.read_at).length };
    BOOKING_STATUSES.forEach(st => { counts[st] = all.filter(b => b.status === st).length; });
    let bookings = all;
    if (filter === 'new') bookings = all.filter(b => !b.read_at);
    else if (BOOKING_STATUSES.includes(filter)) bookings = all.filter(b => b.status === filter);
    res.render('admin/bookings', { bookings, filter, counts, statuses: BOOKING_STATUSES });
  } catch (e) {
    console.error('Admin bookings failed:', e);
    res.status(500).send('Could not load bookings.');
  }
});

app.get('/admin/bookings/:id', requireAdmin, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM bookings WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/admin/bookings');
    const booking = r.rows[0];
    if (!booking.read_at) {
      booking.read_at = new Date().toISOString();
      await pool.query('UPDATE bookings SET read_at = $1 WHERE id = $2', [booking.read_at, booking.id]);
      res.locals.newBookingCount = Math.max(0, (res.locals.newBookingCount || 1) - 1);
    }
    const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
    res.render('admin/booking-detail', { booking, statuses: BOOKING_STATUSES, settings, saved: req.query.saved });
  } catch (e) {
    console.error('Admin booking detail failed:', e);
    res.status(500).send('Could not load this booking.');
  }
});

app.post('/admin/bookings/:id/status', requireAdmin, async (req, res) => {
  try {
    if (BOOKING_STATUSES.includes(req.body.status)) {
      await pool.query('UPDATE bookings SET status = $1, read_at = COALESCE(read_at, $3) WHERE id = $2',
        [req.body.status, req.params.id, new Date().toISOString()]);
    }
  } catch (e) { console.error('Booking status update failed:', e); }
  if (req.body.back === 'detail') return res.redirect('/admin/bookings/' + encodeURIComponent(req.params.id) + '?saved=1');
  res.redirect('/admin/bookings' + (req.body.filter ? '?filter=' + encodeURIComponent(req.body.filter) : ''));
});

app.post('/admin/bookings/:id/notes', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE bookings SET notes = $1 WHERE id = $2', [String(req.body.notes || '').slice(0, 10000), req.params.id]);
  } catch (e) { console.error('Booking notes update failed:', e); }
  res.redirect('/admin/bookings/' + encodeURIComponent(req.params.id) + '?saved=1');
});

app.post('/admin/bookings/delete-selected', requireAdmin, async (req, res) => {
  const ids = [].concat(req.body.ids || []).map(String).slice(0, 1000);
  try {
    if (ids.length) await pool.query('DELETE FROM bookings WHERE id = ANY($1::text[])', [ids]);
  } catch (e) { console.error('Booking bulk delete failed:', e); }
  res.redirect('/admin/bookings' + (req.body.filter && req.body.filter !== 'all' ? '?filter=' + encodeURIComponent(req.body.filter) : '') );
});

app.post('/admin/bookings/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM bookings WHERE id = $1', [req.params.id]);
  } catch (e) { console.error('Booking delete failed:', e); }
  res.redirect('/admin/bookings');
});

app.post('/admin/bookings/:id/unread', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE bookings SET read_at = NULL WHERE id = $1', [req.params.id]);
  } catch (e) { console.error('Booking mark unread failed:', e); }
  res.redirect('/admin/bookings');
});

app.get('/admin/settings', requireAdmin, async (req, res) => {
  const settings = formatSettings((await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
  res.render('admin/settings', { settings });
});

app.post('/admin/settings', requireAdmin, upload.fields([{ name: 'heroImage', maxCount: 1 }, { name: 'logo', maxCount: 1 }]), async (req, res) => {
  const current = (await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0];
  let heroImage = req.body.existingHeroImage || current?.hero_image || '';
  let logo = req.body.existingLogo || current?.logo || '';
  if (req.files?.heroImage) heroImage = req.files.heroImage[0].path;
  if (req.files?.logo) logo = req.files.logo[0].path;
  await pool.query(
    'UPDATE settings SET site_name=$1, header=$2, subheader=$3, tagline=$4, location=$5, about=$6, about_content=$7, hero_image=$8, logo=$9, donate_url=$10, email=$11, phone=$12 WHERE id=1',
    [req.body.siteName, req.body.header, req.body.subheader, req.body.tagline, req.body.location, req.body.about, req.body.aboutContent, heroImage, logo, req.body.donateUrl, req.body.email, req.body.phone]
  );
  res.redirect('/admin/settings');
});

app.get('/admin/subscribers', requireAdmin, async (req, res) => {
  const subscribers = (await pool.query('SELECT * FROM subscribers ORDER BY created_at DESC')).rows;
  res.render('admin/subscribers', { subscribers });
});

app.get('/admin/subscribers/export', requireAdmin, async (req, res) => {
  const subscribers = (await pool.query('SELECT email, source, created_at FROM subscribers ORDER BY created_at DESC')).rows;
  const csv = 'email,source,created_at\n' + subscribers.map(s => `${s.email},${s.source},${s.created_at}`).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=subscribers.csv');
  res.send(csv);
});

app.post('/admin/subscribers/delete-selected', requireAdmin, async (req, res) => {
  const ids = [].concat(req.body.ids || []).map(String).slice(0, 5000);
  try {
    if (ids.length) await pool.query('DELETE FROM subscribers WHERE id = ANY($1::text[])', [ids]);
  } catch (e) { console.error('Subscriber bulk delete failed:', e); }
  res.redirect('/admin/subscribers');
});

app.post('/admin/subscribers/:id/delete', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM subscribers WHERE id = $1', [req.params.id]);
  res.redirect('/admin/subscribers');
});

// Admin Products
app.get('/admin/products', requireAdmin, async (req, res) => {
  const products = (await pool.query('SELECT * FROM products ORDER BY created_at DESC')).rows.map(formatProduct);
  res.render('admin/products', { products });
});

app.get('/admin/products/new', requireAdmin, (req, res) => {
  res.render('admin/product-form', { product: null });
});

app.get('/admin/products/:id/edit', requireAdmin, async (req, res) => {
  const result = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  res.render('admin/product-form', { product: formatProduct(result.rows[0]) });
});

app.post('/admin/products', requireAdmin, upload.array('photos', 10), async (req, res) => {
  const photos = req.files ? req.files.map(f => f.path) : [];
  const price = Math.round(parseFloat(req.body.price) * 100);
  const inventory = req.body.inventory === '' ? null : parseInt(req.body.inventory);
  await pool.query(
    'INSERT INTO products (id, name, description, price, category, photos, inventory, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [uuidv4(), req.body.name, req.body.description, price, req.body.category, photos, inventory, req.body.active === 'on', new Date().toISOString()]
  );
  res.redirect('/admin/products');
});

app.post('/admin/products/:id', requireAdmin, upload.array('photos', 10), async (req, res) => {
  const newPhotos = req.files ? req.files.map(f => f.path) : [];
  let existingPhotos = req.body.existingPhotos ? (Array.isArray(req.body.existingPhotos) ? req.body.existingPhotos : [req.body.existingPhotos]) : [];
  const deletePhotos = req.body.deletePhotos ? (Array.isArray(req.body.deletePhotos) ? req.body.deletePhotos : [req.body.deletePhotos]) : [];
  existingPhotos = existingPhotos.filter(p => !deletePhotos.includes(p));
  const price = Math.round(parseFloat(req.body.price) * 100);
  const inventory = req.body.inventory === '' ? null : parseInt(req.body.inventory);
  await pool.query(
    'UPDATE products SET name=$1, description=$2, price=$3, category=$4, photos=$5, inventory=$6, active=$7 WHERE id=$8',
    [req.body.name, req.body.description, price, req.body.category, [...existingPhotos, ...newPhotos], inventory, req.body.active === 'on', req.params.id]
  );
  res.redirect('/admin/products');
});

app.post('/admin/products/:id/delete', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  res.redirect('/admin/products');
});

// Admin Orders
app.get('/admin/orders', requireAdmin, async (req, res) => {
  const orders = (await pool.query('SELECT * FROM orders ORDER BY created_at DESC')).rows.map(formatOrder);
  res.render('admin/orders', { orders });
});

app.get('/admin/orders/:id', requireAdmin, async (req, res) => {
  const result = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).send('Not found');
  const order = formatOrder(result.rows[0]);
  res.render('admin/order-detail', { order });
});

app.post('/admin/orders/:id/status', requireAdmin, async (req, res) => {
  await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [req.body.status, req.params.id]);
  res.redirect('/admin/orders');
});

app.listen(PORT, () => console.log(`Sanctuary running on port ${PORT}`));
